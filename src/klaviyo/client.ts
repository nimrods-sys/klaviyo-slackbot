import axios, { AxiosInstance } from 'axios';
import {
  KlaviyoMetricAggregateResponse,
  KlaviyoMetricsResponse,
  CampaignRates,
  CampaignDay,
  CampaignResult,
} from './types';

export class KlaviyoClient {
  private client: AxiosInstance;
  private readonly apiVersion = '2024-10-15';

  constructor(apiKey: string) {
    this.client = axios.create({
      baseURL: 'https://a.klaviyo.com/api',
      headers: {
        'Authorization': `Klaviyo-API-Key ${apiKey}`,
        'revision': this.apiVersion,
        'Content-Type': 'application/json',
      },
    });
  }

  private async sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private readonly placedOrderMetricId: string = 'TdrsKG';

  private getPlacedOrderMetricId(): string {
    return this.placedOrderMetricId;
  }

  private receivedEmailMetricId?: string;

  /** Retry a request on 429 rate limit responses with backoff. */
  private async withRateLimitRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (error) {
        if (axios.isAxiosError(error) && error.response?.status === 429 && attempt < maxRetries) {
          const retryAfterHeader = Number(error.response.headers?.['retry-after']);
          const waitMs = retryAfterHeader > 0 ? retryAfterHeader * 1000 : Math.pow(2, attempt) * 1000;
          console.log(`Rate limited. Waiting ${waitMs}ms before retry...`);
          await this.sleep(waitMs);
          continue;
        }
        throw error;
      }
    }
  }

  /** Find (and cache) the ID of Klaviyo's built-in "Received Email" metric. */
  private async getReceivedEmailMetricId(): Promise<string> {
    if (this.receivedEmailMetricId) return this.receivedEmailMetricId;

    let nextUrl: string | undefined = '/metrics';
    while (nextUrl) {
      const url: string = nextUrl;
      const response = await this.withRateLimitRetry(() => this.client.get<KlaviyoMetricsResponse>(url));
      const match = response.data.data.find(
        (m) => m.attributes.name === 'Received Email' && (m.attributes.integration?.name ?? 'Klaviyo') === 'Klaviyo'
      );
      if (match) {
        this.receivedEmailMetricId = match.id;
        console.log(`Using Received Email metric ID: ${match.id}`);
        return match.id;
      }
      nextUrl = response.data.links?.next ?? undefined;
    }

    throw new Error('Could not find the "Received Email" metric in this Klaviyo account.');
  }

  /**
   * Count unique people who received a campaign email between `start` (inclusive) and `end` (exclusive).
   * Both are ISO 8601 timestamps with an explicit offset. Flow emails are excluded.
   * `timeZone` controls how Klaviyo buckets the results into days.
   */
  async getCampaignRecipients(start: string, end: string, timeZone: string): Promise<number> {
    try {
      const metricId = await this.getReceivedEmailMetricId();

      // Group by flow: flow emails land in one row per flow, campaign emails (no flow)
      // land in the row whose flow dimension is empty.
      const response = await this.withRateLimitRetry(() =>
        this.client.post<KlaviyoMetricAggregateResponse>('/metric-aggregates/', {
          data: {
            type: 'metric-aggregate',
            attributes: {
              metric_id: metricId,
              measurements: ['unique'],
              interval: 'day',
              by: ['$flow'],
              timezone: timeZone,
              filter: [`greater-or-equal(datetime,${start})`, `less-than(datetime,${end})`],
            },
          },
        })
      );

      const rows = response.data.data.attributes.data ?? [];
      const campaignRows = rows.filter((row) => !row.dimensions?.[0]);
      console.log(
        `Received Email ${start} -> ${end}: ${rows.length} rows, flow dimensions:`,
        rows.map((row) => row.dimensions?.[0] ?? '(none)')
      );

      // The window sits inside a single local day, so there is one day bucket and
      // summing "unique" does not double count people.
      const recipients = campaignRows.reduce(
        (total, row) => total + (row.measurements.unique ?? []).reduce((a, b) => a + (b ?? 0), 0),
        0
      );
      console.log(`Campaign recipients ${start} -> ${end}: ${recipients}`);
      return recipients;
    } catch (error) {
      if (axios.isAxiosError(error)) {
        console.error('Klaviyo API error:', error.response?.data || error.message);
        throw new Error(`Failed to fetch campaign recipients: ${error.response?.data?.errors?.[0]?.detail || error.message}`);
      }
      throw error;
    }
  }

  /**
   * All campaigns (email and SMS) sent between `start` and `end` (ISO 8601 with offset), from one
   * Klaviyo campaign values report: each campaign's deliveries and Placed Order revenue, plus
   * open rate, click-to-open rate and click-to-order conversion rate across the email campaigns.
   * Open rate is unique opens / delivered, CTR is unique clicks / unique opens, and CVR is unique
   * conversions / unique clicks. With `withNames`, campaign names are looked up too (in parallel).
   */
  async getCampaignDay(start: string, end: string, withNames = false): Promise<CampaignDay> {
    // Klaviyo allows only ~2 campaign reports a minute, so finished days (which barely change)
    // are reused for 30 minutes. Windows ending within the last day are always fetched fresh.
    const key = `${start}|${end}|${withNames}`;
    const cached = this.dayCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.day;
    const day = await this.fetchCampaignDay(start, end, withNames);
    if (new Date(end).getTime() < Date.now() - 24 * 60 * 60 * 1000) {
      this.dayCache.set(key, { day, expires: Date.now() + 30 * 60 * 1000 });
    }
    return day;
  }

  private dayCache = new Map<string, { day: CampaignDay; expires: number }>();

  private async fetchCampaignDay(start: string, end: string, withNames: boolean): Promise<CampaignDay> {
    try {
      const response = await this.withRateLimitRetry(
        () =>
          this.client.post('/campaign-values-reports/', {
            data: {
              type: 'campaign-values-report',
              attributes: {
                statistics: ['delivered', 'opens_unique', 'clicks_unique', 'conversion_uniques', 'conversion_value'],
                conversion_metric_id: this.getPlacedOrderMetricId(),
                timeframe: { start, end },
              },
            },
          }),
        5
      );

      const results: Array<{
        groupings?: { campaign_id?: string; send_channel?: string };
        statistics?: Record<string, number | null>;
      }> = response.data?.data?.attributes?.results ?? [];
      const stat = (r: (typeof results)[number], key: string) => r.statistics?.[key] ?? 0;

      // Rates cover email only, as before: SMS has no opens.
      const email = results.filter((r) => r.groupings?.send_channel === 'email');
      const total = (key: string) => email.reduce((sum, r) => sum + stat(r, key), 0);
      const delivered = total('delivered');
      const rates: CampaignRates = {
        campaigns: email.length,
        delivered,
        opens: total('opens_unique'),
        clicks: total('clicks_unique'),
        conversions: total('conversion_uniques'),
        openRate: delivered > 0 ? total('opens_unique') / delivered : 0,
        // CTR = people who clicked / people who opened (click-to-open rate), not / delivered.
        clickRate: total('opens_unique') > 0 ? total('clicks_unique') / total('opens_unique') : 0,
        // CVR = orders / people who clicked (click-to-order rate), not orders / delivered.
        conversionRate: total('clicks_unique') > 0 ? total('conversion_uniques') / total('clicks_unique') : 0,
      };

      // One row per campaign message; merge rows of the same campaign.
      const byCampaign = new Map<string, CampaignResult>();
      for (const r of results) {
        const id = r.groupings?.campaign_id;
        if (!id) continue;
        const c = byCampaign.get(id) ?? { campaignId: id, name: id, channel: r.groupings?.send_channel ?? 'email', delivered: 0, revenue: 0 };
        c.delivered += stat(r, 'delivered');
        c.revenue += stat(r, 'conversion_value');
        byCampaign.set(id, c);
      }
      const campaigns = [...byCampaign.values()].sort((a, b) => b.revenue - a.revenue);
      if (withNames) await this.fillCampaignNames(campaigns);

      const day: CampaignDay = { rates, revenue: campaigns.reduce((sum, c) => sum + c.revenue, 0), campaigns };
      console.log(`Campaign day ${start} -> ${end}: ${campaigns.length} campaigns, revenue ${day.revenue}`, rates);
      return day;
    } catch (error) {
      if (axios.isAxiosError(error)) {
        console.error('Klaviyo API error:', error.response?.data || error.message);
        throw new Error(`Failed to fetch campaign report: ${error.response?.data?.errors?.[0]?.detail || error.message}`);
      }
      throw error;
    }
  }

  /** Look up campaign names in parallel; a failed lookup keeps the id as the name. */
  private async fillCampaignNames(campaigns: CampaignResult[]): Promise<void> {
    await Promise.all(
      campaigns.map(async (c) => {
        try {
          const res = await this.withRateLimitRetry(() =>
            this.client.get(`/campaigns/${c.campaignId}`, { params: { 'fields[campaign]': 'name' } })
          );
          c.name = res.data?.data?.attributes?.name || c.campaignId;
        } catch (error) {
          console.warn(`Could not read name of campaign ${c.campaignId}`);
        }
      })
    );
  }

  /** The account's timezone as configured in Klaviyo (needs the Accounts: Read scope). */
  async getAccountTimezone(): Promise<string | undefined> {
    try {
      const response = await this.client.get('/accounts');
      return response.data?.data?.[0]?.attributes?.timezone || undefined;
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      console.warn(`Could not read Klaviyo account timezone (status ${status ?? 'n/a'}).`);
      return undefined;
    }
  }

  async testConnection(): Promise<boolean> {
    try {
      // Test with campaigns endpoint since that's what we actually use
      await this.client.get('/campaigns', {
        params: {
          'filter': 'equals(messages.channel,"email")',
        },
      });
      return true;
    } catch (error) {
      if (axios.isAxiosError(error)) {
        console.error('Klaviyo connection test failed:');
        console.error('Status:', error.response?.status);
        console.error('Error details:', JSON.stringify(error.response?.data, null, 2));
      } else {
        console.error('Klaviyo connection test failed:', error);
      }
      return false;
    }
  }
}
