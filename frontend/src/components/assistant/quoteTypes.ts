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

export type AssistantQuoteDocument = {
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
  files: { id: string; name: string; status: JobStatus; error?: string | null }[];
  result?: {
    documents: AssistantQuoteDocument[];
    groups: AssistantQuoteGroup[];
    rates_profile: string | null;
  } | null;
  error?: string | null;
};

export const isActiveAssistantJob = (status?: JobStatus) =>
  status === 'queued' || status === 'processing';
