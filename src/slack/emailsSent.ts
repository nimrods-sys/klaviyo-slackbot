import { SlackCommandMiddlewareArgs, AllMiddlewareArgs } from '@slack/bolt';
import { KlaviyoClient } from '../klaviyo/client';
import { CampaignDay, CampaignRates, CampaignResult } from '../klaviyo/types';
import {
  addDays,
  formatPrettyDate,
  localToIso,
  nowInTimezone,
  parseIsoDate,
  sameWeekdayLastYear,
} from '../utils/dates';

const numberFormat = new Intl.NumberFormat('en-US');
const moneyFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

function formatPeople(count: number): string {
  return count === 0 ? 'none' : `${numberFormat.format(count)} people`;
}

function formatPercent(fraction: number, decimals: number): string {
  return `${(fraction * 100).toFixed(decimals)}%`;
}

function formatRates(rates: CampaignRates | null): string | null {
  if (!rates) return 'Open rate, CTR and CVR unavailable right now';
  if (rates.delivered === 0) return null;
  return [
    `Open rate ${formatPercent(rates.openRate, 1)}`,
    `CTR ${formatPercent(rates.clickRate, 2)}`,
    `CVR ${formatPercent(rates.conversionRate, 2)}`,
  ].join(' · ');
}

/** The campaign report is nice to have: if it fails, still show the people counts. */
async function getDayOrNull(
  klaviyoClient: KlaviyoClient,
  start: string,
  end: string,
  withNames: boolean
): Promise<CampaignDay | null> {
  try {
    return await klaviyoClient.getCampaignDay(start, end, withNames);
  } catch (error) {
    console.error('Could not fetch campaign report:', error);
    return null;
  }
}

/** e.g. "• ✉️ BFCM Rewind 20% off $99+ (warm states): $50,507 · 897,302 delivered" */
function formatCampaign(c: CampaignResult): string {
  const icon = c.channel === 'sms' ? '📱' : '✉️';
  return `• ${icon} ${c.name}: *${moneyFormat.format(c.revenue)}* · ${numberFormat.format(c.delivered)} delivered`;
}

/** e.g. "🟢 *$4,210 more* campaign revenue (+6.8%)" */
function formatRevenueDifference(current: number, previous: number): string {
  const diff = current - previous;
  const pct = previous > 0 ? ` (${diff > 0 ? '+' : ''}${((diff / previous) * 100).toFixed(1)}%)` : '';
  if (Math.round(diff) > 0) return `🟢 *${moneyFormat.format(diff)} more* campaign revenue${pct}`;
  if (Math.round(diff) < 0) return `🔴 *${moneyFormat.format(-diff)} less* campaign revenue${pct}`;
  return '⚪ Same campaign revenue';
}

/** e.g. "🟢 *1,234 more people* opened (+12.3%)" / "🔴 *56 fewer people* clicked (-4.0%)". */
function formatDifference(current: number, previous: number, action: string): string {
  const diff = current - previous;
  // YoY change; left out when last year was 0 (no meaningful %).
  const pct = previous > 0 ? ` (${diff > 0 ? '+' : ''}${((diff / previous) * 100).toFixed(1)}%)` : '';
  if (diff > 0) return `🟢 *${numberFormat.format(diff)} more people* ${action}${pct}`;
  if (diff < 0) return `🔴 *${numberFormat.format(-diff)} fewer people* ${action}${pct}`;
  return `⚪ Same number of people ${action}`;
}

/** Opens/clicks/conversions for a day: zero if nothing was sent, null if the rates report failed. */
function engagement(people: number, rates: CampaignRates | null) {
  if (people === 0) return { opens: 0, clicks: 0, conversions: 0 };
  // People were emailed but the report has no deliveries for them yet: unknown, not zero.
  if (!rates || rates.delivered === 0) return null;
  return rates;
}

/**
 * /emails-sent [YYYY-MM-DD] (also answers /campaign-revenue)
 * Compares how many people we emailed with campaigns on a day vs. the same weekday last year
 * (364 days earlier), and lists the day's campaigns (email and SMS) with their revenue.
 * Flow emails are not counted.
 * Defaults to today. For today, last year is cut off at the same time of day so the comparison is fair.
 */
export function createEmailsSentHandler(klaviyoClient: KlaviyoClient, timeZone: string) {
  return async ({ command, ack, respond }: SlackCommandMiddlewareArgs & AllMiddlewareArgs) => {
    await ack();

    const input = command.text.trim();
    const now = nowInTimezone(timeZone);
    const date = input ? parseIsoDate(input) : now.date;

    if (!date) {
      await respond({
        text: 'Please provide a valid date in YYYY-MM-DD format, or leave it empty for today.\n\nExample: `/emails-sent 2026-11-19`',
        response_type: 'ephemeral',
      });
      return;
    }

    if (date > now.date) {
      await respond({ text: `${date} is in the future.`, response_type: 'ephemeral' });
      return;
    }

    const lastYearDate = sameWeekdayLastYear(date);
    const isToday = date === now.date;
    // For today, only compare up to the current time of day; otherwise compare full days.
    const window = (d: string) => ({
      start: localToIso(d, '00:00:00', timeZone),
      end: isToday ? localToIso(d, now.time, timeZone) : localToIso(addDays(d, 1), '00:00:00', timeZone),
    });

    try {
      const thisYearWindow = window(date);
      const lastYearWindow = window(lastYearDate);
      const current = await klaviyoClient.getCampaignRecipients(thisYearWindow.start, thisYearWindow.end, timeZone);
      const previous = await klaviyoClient.getCampaignRecipients(lastYearWindow.start, lastYearWindow.end, timeZone);
      // One report per day gives rates, revenue and (for the asked-for day) each campaign.
      const currentDay = await getDayOrNull(klaviyoClient, thisYearWindow.start, thisYearWindow.end, true);
      const previousDay = await getDayOrNull(klaviyoClient, lastYearWindow.start, lastYearWindow.end, false);
      const currentRates = current > 0 && currentDay ? currentDay.rates : null;
      const previousRates = previous > 0 && previousDay ? previousDay.rates : null;

      const dayLines = (d: string, people: number, rates: CampaignRates | null, day: CampaignDay | null) => {
        const revenue = day && day.campaigns.length > 0 ? ` · ${moneyFormat.format(day.revenue)} revenue` : '';
        const lines = [`*${formatPrettyDate(d)}:* ${formatPeople(people)}${revenue}`];
        const ratesLine = people > 0 ? formatRates(rates) : null;
        if (ratesLine) lines.push(ratesLine);
        return lines;
      };

      const lines = [
        `📧 *Campaigns: ${formatPrettyDate(date)} vs ${formatPrettyDate(lastYearDate)}*`,
        isToday ? `_Today so far (up to ${now.time.slice(0, 5)} ${timeZone}); last year is cut off at the same time._` : `_Full day, ${timeZone}._`,
        '',
        ...dayLines(date, current, currentRates, currentDay),
        ...dayLines(lastYearDate, previous, previousRates, previousDay),
      ];
      if (current === 0 && previous === 0) {
        lines.push('', 'No campaigns sent on either day.');
      } else {
        lines.push('', formatDifference(current, previous, 'emailed than last year'));
        const hasCampaigns = (day: CampaignDay | null) => !!day && day.campaigns.length > 0;
        if (currentDay && previousDay && (hasCampaigns(currentDay) || hasCampaigns(previousDay))) {
          lines.push(formatRevenueDifference(currentDay.revenue, previousDay.revenue));
        }
        const thisYear = engagement(current, currentRates);
        const lastYear = engagement(previous, previousRates);
        if (thisYear && lastYear) {
          lines.push(
            formatDifference(thisYear.opens, lastYear.opens, 'opened'),
            formatDifference(thisYear.clicks, lastYear.clicks, 'clicked'),
            formatDifference(thisYear.conversions, lastYear.conversions, 'converted')
          );
        }
      }
      if (currentDay && currentDay.campaigns.length > 0) {
        lines.push('', `*Sent ${formatPrettyDate(date)}:*`, ...currentDay.campaigns.map(formatCampaign));
      } else if (!currentDay && current > 0) {
        lines.push('', '_Campaign names and revenue unavailable right now._');
      }
      if (isToday && current > 0) {
        lines.push('', '_Today\'s revenue, open, click and conversion rates are still coming in._');
      }

      await respond({ text: lines.join('\n'), response_type: 'in_channel' });
    } catch (error) {
      console.error('Error handling emails-sent command:', error);
      const errorMessage = error instanceof Error ? error.message : 'An unexpected error occurred';
      await respond({
        text: `Unable to fetch email volume from Klaviyo.\n\nError: ${errorMessage}`,
        response_type: 'in_channel',
      });
    }
  };
}
