export interface KlaviyoCampaign {
  type: string;
  id: string;
  attributes: {
    name: string;
    status: string;
    archived: boolean;
    audiences: {
      included: string[];
      excluded: string[];
    };
    send_options: {
      use_smart_sending: boolean;
      is_transactional: boolean;
    };
    tracking_options: {
      is_add_utm: boolean;
      utm_params: Array<{
        name: string;
        value: string;
      }>;
      is_tracking_clicks: boolean;
      is_tracking_opens: boolean;
    };
    send_strategy: {
      method: string;
      options_static: {
        datetime: string;
        is_local: boolean;
        send_past_recipients_immediately: boolean;
      };
    };
    created_at: string;
    scheduled_at: string;
    updated_at: string;
    send_time?: string;
  };
  relationships?: {
    campaign_messages?: {
      data: Array<{
        type: string;
        id: string;
      }>;
    };
  };
}

export interface KlaviyoCampaignsResponse {
  data: KlaviyoCampaign[];
  links?: {
    self: string;
    next?: string;
    prev?: string;
  };
}

export interface KlaviyoMetricAggregateQuery {
  data: {
    type: string;
    attributes: {
      metric_id: string;
      measurements: string[];
      interval?: string;
      page_size?: number;
      timezone?: string;
      filter?: string[];
      sort?: string;
    };
  };
}

export interface KlaviyoMetricAggregateResponse {
  data: {
    type: string;
    id: string;
    attributes: {
      dates: string[];
      data: Array<{
        dimensions: string[];
        measurements: {
          sum_value?: number[];
          count?: number[];
          unique?: number[];
        };
      }>;
    };
  };
}

export interface KlaviyoMetric {
  type: string;
  id: string;
  attributes: {
    name: string;
    integration?: {
      name?: string;
    } | null;
  };
}

export interface KlaviyoMetricsResponse {
  data: KlaviyoMetric[];
  links?: {
    next?: string | null;
  };
}

export interface CampaignRates {
  /** Number of email campaigns sent in the window. */
  campaigns: number;
  /** Emails delivered by those campaigns (the denominator for the rates). */
  delivered: number;
  /** People who opened, clicked, and placed an order (unique profiles, summed across campaigns). */
  opens: number;
  clicks: number;
  conversions: number;
  /** Unique opens / delivered, as a fraction (0.42 = 42%). */
  openRate: number;
  /** Unique clicks / unique opens (click-to-open rate). */
  clickRate: number;
  /** Unique placed-order conversions / unique clickers (click-to-order rate). */
  conversionRate: number;
}

/** One campaign sent in a window, from Klaviyo's campaign values report. */
export interface CampaignResult {
  campaignId: string;
  /** Campaign name in Klaviyo; the id if the name couldn't be read. */
  name: string;
  channel: 'email' | 'sms' | string;
  delivered: number;
  /** Placed Order revenue attributed to the campaign. */
  revenue: number;
}

/** Everything /emails-sent shows for one day of campaigns. */
export interface CampaignDay {
  /** Open/click/conversion rates across the day's email campaigns. */
  rates: CampaignRates;
  /** Placed Order revenue across all the day's campaigns, email and SMS. */
  revenue: number;
  /** The day's campaigns (email and SMS), highest revenue first. Names only when asked for. */
  campaigns: CampaignResult[];
}
