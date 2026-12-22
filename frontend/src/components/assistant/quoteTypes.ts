export type AssistantCatalogueCandidate = {
  nomenclature_id: string;
  name: string;
  article: string | null;
  cas: string | null;
  packings: { id: string; name: string }[];
};

export type AssistantQuoteBasis = 'package' | 'mass' | 'volume' | 'other';

export type AssistantQuoteRow = {
  name: string | null;
  manufacturer?: string | null;
  manufacturer_source?: 'supplier' | 'catalog' | 'document' | null;
  transport_hazard?: string | null;
  catalog_hazard?: string | null;
  product_group?: string | null;
  catalog_group?: string | null;
  storage_temperature?: string | null;
  catalog_temperature?: string | null;
  article: string | null;
  cas: string | null;
  packaging: string | null;
  quantity: string | number | null;
  unit_price: string | number | null;
  quantity_basis: AssistantQuoteBasis | null;
  price_basis: AssistantQuoteBasis | null;
  draft_quantity: string | null;
  draft_unit_price: string | null;
  currency: string | null;
  delivery_days: number | null;
  lead_time?: string | null;
  page: number | null;
  match_status: 'matched' | 'ambiguous' | 'missing';
  candidates: AssistantCatalogueCandidate[];
  nomenclature_id: string | null;
  packing_id: string | null;
  currency_id: string | null;
  source_request_item_id: string | null;
  unit_price_rub: string | null;
};

export type OfferDetails = Record<
  | 'article'
  | 'manufacturer'
  | 'product_group'
  | 'storage_temperature'
  | 'transport_hazard'
  | 'name'
  | 'cas'
  | 'packaging',
  string
>;
export type ReviewItem = {
  catalog_action?: '' | 'product' | 'packing';
  source_version?: number | null;
  source_index: number | null;
  details: OfferDetails;
  source_request_item_id: string;
  nomenclature_id: string;
  packing_id: string;
  quantity: string;
  unit_price: string;
  currency_id: string;
  delivery_days: string;
};
export type QuoteDraft = ReviewItem & {
  key: number;
  original?: AssistantQuoteRow;
  historyHint?: string;
};
export type FreightDraft = {
  enabled: boolean;
  amount: string;
  currency_id: string;
  comment: string;
};
export type ReviewDraft = {
  supplier_id: string;
  rfq_id: string;
  freight: FreightDraft;
  rows: ReviewItem[];
};

export type AssistantQuoteDocument = {
  job_id?: string;
  review_version?: number;
  review?: {
    draft: ReviewDraft;
    updated_at: string;
    quote_id?: string;
    quote_number?: string;
  } | null;
  file_id: string;
  filename: string;
  supplier: string | null;
  supplier_id: string | null;
  payment_terms: string | null;
  warnings?: string[];
  items: AssistantQuoteRow[];
};

export type AssistantQuoteGroup = {
  title: string;
  nomenclature_id: string;
  packing_id: string;
  offers: { file_id: string; item_index: number }[];
};

type JobStatus = 'queued' | 'processing' | 'completed' | 'failed';

export type AssistantQuoteJob = {
  id: string;
  status: JobStatus;
  created_at: string;
  files: {
    review_status?: 'draft' | 'posted' | null;
    id: string;
    name: string;
    status: JobStatus;
    error?: string | null;
  }[];
  result?: {
    documents: AssistantQuoteDocument[];
    groups: AssistantQuoteGroup[];
    rates_profile: string | null;
  } | null;
  error?: string | null;
};

export const isActiveAssistantJob = (status?: JobStatus) =>
  status === 'queued' || status === 'processing';
