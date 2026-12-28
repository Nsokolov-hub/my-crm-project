export type AssistantCatalogueCandidate = {
  nomenclature_id: string;
  name: string;
  article: string | null;
  cas: string | null;
  manufacturer?: string | null;
  purity?: string | null;
  packings: { id: string; name: string }[];
};

export type AssistantQuoteBasis = 'package' | 'mass' | 'volume' | 'other';

type FieldEvidence = {
  status: 'extracted' | 'verified' | 'suggested' | 'not_found' | 'requires_document' | 'conflict';
  original_value?: string | number | null;
  suggested_value?: string | number | null;
  catalog_value?: string | null;
  source?: 'document' | 'catalog' | 'supplier' | 'model' | 'crm' | null;
};

export type AssistantQuoteRow = {
  name: string | null;
  manufacturer?: string | null;
  manufacturer_source?: 'supplier' | 'catalog' | 'document' | null;
  transport_hazard?: string | null;
  catalog_hazard?: string | null;
  product_group?: string | null;
  catalog_group?: string | null;
  catalog_action_suggested?: '' | 'product' | 'packing';
  catalog_review_reason?: string | null;
  catalog_packaging?: string | null;
  storage_temperature?: string | null;
  catalog_temperature?: string | null;
  article: string | null;
  cas: string | null;
  cas_raw?: string | null;
  cas_numbers?: string[];
  name_ru?: string | null;
  supplier_article?: string | null;
  brand?: string | null;
  purity?: string | null;
  notes?: string | null;
  line_total?: string | null;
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
  lead_time_min_days?: number | null;
  lead_time_max_days?: number | null;
  page: number | null;
  sheet?: string | null;
  row?: number | null;
  match_status: 'matched' | 'ambiguous' | 'missing';
  candidates: AssistantCatalogueCandidate[];
  nomenclature_id: string | null;
  packing_id: string | null;
  currency_id: string | null;
  source_request_item_id: string | null;
  unit_price_rub: string | null;
  warnings?: string[];
  match_conflicts?: string[];
  field_evidence?: Record<string, FieldEvidence>;
  request_candidates?: { id: string; description: string; packaging: string | null }[];
};

export type OfferDetails = Record<
  | 'article'
  | 'supplier_article'
  | 'manufacturer'
  | 'name_ru'
  | 'purity'
  | 'notes'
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
  catalog_manual?: boolean | null;
  source_version?: number | null;
  manual_fields?: string[];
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
  quotation_number?: string | null;
  quotation_date?: string | null;
  validity?: string | null;
  document_currency?: string | null;
  delivery_terms?: string | null;
  freight?: string | null;
  freight_suggested?: FreightDraft | null;
  rfq_id_suggested?: string | null;
  total_amount?: string | null;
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

export function cataloguePackaging(value: string) {
  return /^(pc|pcs|шт)\.?$/i.test(value.trim()) ? '1 pcs' : value.trim();
}

export function suggestedDetails(row: AssistantQuoteRow): OfferDetails {
  const field = (
    key: 'product_group' | 'storage_temperature' | 'transport_hazard',
    fallback?: string | null,
  ) => {
    const evidence = row.field_evidence?.[key];
    return evidence ? String(evidence.suggested_value ?? '') : row[key] || fallback || '';
  };
  return {
    article: row.article || '',
    manufacturer: row.manufacturer || '',
    name: row.name || '',
    supplier_article: row.supplier_article || '',
    name_ru: row.name_ru || '',
    purity: row.purity || '',
    notes: row.notes || '',
    cas: row.cas || '',
    packaging: row.catalog_packaging || cataloguePackaging(row.packaging || ''),
    product_group: field('product_group', row.catalog_group),
    storage_temperature: field('storage_temperature', row.catalog_temperature),
    transport_hazard: field('transport_hazard', row.catalog_hazard),
  };
}

const draftFields = [
  'source_request_item_id',
  'nomenclature_id',
  'packing_id',
  'quantity',
  'unit_price',
  'currency_id',
  'delivery_days',
] as const;

function originalDraftFields(source?: AssistantQuoteRow) {
  return {
    source_request_item_id: source?.source_request_item_id || '',
    nomenclature_id: source?.nomenclature_id || '',
    packing_id: source?.packing_id || '',
    quantity: source?.draft_quantity ?? '',
    unit_price: source?.draft_unit_price ?? '',
    currency_id: source?.currency_id || '',
    delivery_days: String(source?.delivery_days ?? ''),
  };
}

export function legacyManualFields(row: QuoteDraft): string[] {
  if (row.manual_fields) return row.manual_fields;
  if (!row.original) return [];
  const details = suggestedDetails(row.original);
  const fields = originalDraftFields(row.original);
  return [
    ...(Object.keys(details) as (keyof OfferDetails)[])
      .filter((key) => row.details[key] !== details[key])
      .map((key) => `details.${key}`),
    ...draftFields.filter((key) => row[key] !== fields[key]),
  ];
}

export function applyRecheck(
  row: QuoteDraft,
  suggestion: QuoteDraft,
  canCreate: boolean,
  fillOnly = false,
): QuoteDraft {
  const manual = new Set(row.manual_fields || []);
  const tracked = Array.isArray(row.manual_fields);
  const old = row.original ? suggestedDetails(row.original) : undefined;
  const details = { ...row.details };
  for (const key of Object.keys(details) as (keyof OfferDetails)[]) {
    if (
      row.catalog_manual &&
      row.nomenclature_id !== suggestion.nomenclature_id &&
      suggestion.original?.field_evidence?.[key]?.source === 'catalog'
    )
      continue;
    if (
      !manual.has(`details.${key}`) &&
      (tracked || !old || details[key] === old[key]) &&
      (!fillOnly || !details[key])
    )
      details[key] = suggestion.details[key];
  }
  const updated = { ...row, original: suggestion.original, details };
  const oldFields = originalDraftFields(row.original);
  for (const key of draftFields) {
    if (manual.has(key) || (!tracked && row[key] !== oldFields[key]) || (fillOnly && row[key]))
      continue;
    if (row.catalog_manual && (key === 'nomenclature_id' || key === 'packing_id')) continue;
    updated[key] = suggestion[key];
  }
  return applyCataloguePlan(updated, canCreate);
}

export function rejectInferred(row: QuoteDraft): QuoteDraft {
  const details = { ...row.details };
  const manual = new Set(row.manual_fields || []);
  for (const key of [
    'manufacturer',
    'product_group',
    'storage_temperature',
    'transport_hazard',
    'name_ru',
  ] as const) {
    const evidence = row.original?.field_evidence?.[key];
    if (
      evidence &&
      (evidence.source === 'catalog' ||
        evidence.source === 'supplier' ||
        evidence.source === 'model') &&
      String(evidence.suggested_value ?? '') === details[key] &&
      !manual.has(`details.${key}`)
    ) {
      details[key] = '';
      manual.add(`details.${key}`);
    }
  }
  return {
    ...row,
    details,
    manual_fields: [...manual],
    ...(row.catalog_action && row.catalog_manual === false
      ? { catalog_action: '' as const, catalog_manual: true }
      : {}),
  };
}

function samePrintedIdentity(row: QuoteDraft) {
  const source = row.original;
  const normalized = (value?: string | null) => (value || '').trim().toLowerCase();
  return Boolean(
    source &&
    normalized(row.details.article) === normalized(source.article) &&
    normalized(row.details.cas) === normalized(source.cas) &&
    normalized(cataloguePackaging(row.details.packaging)) ===
      normalized(source.catalog_packaging || cataloguePackaging(source.packaging || '')) &&
    (!row.nomenclature_id || row.nomenclature_id === source.nomenclature_id),
  );
}

/** The server compares against the current catalogue. Respect all manually selected products and refusals. */
export function applyCataloguePlan(row: QuoteDraft, canCreate: boolean, force = false): QuoteDraft {
  if (!canCreate) return row.catalog_action ? { ...row, catalog_action: '' } : row;
  if (
    (!force &&
      (row.catalog_manual === true || (row.catalog_manual == null && row.catalog_action))) ||
    row.packing_id ||
    !samePrintedIdentity(row)
  )
    return row;
  const source = row.original!;
  const suggested = source.catalog_action_suggested;
  if (source.nomenclature_id && source.packing_id) {
    return {
      ...row,
      nomenclature_id: source.nomenclature_id,
      packing_id: source.packing_id,
      catalog_action: '',
      catalog_manual: false,
    };
  }
  if (suggested === 'product' || suggested === 'packing') {
    // Don't use a stale automatic action if a different existing product was deliberately chosen.
    if (suggested === 'product' && row.nomenclature_id) return row;
    return {
      ...row,
      catalog_action: suggested,
      catalog_manual: false,
      nomenclature_id: source.nomenclature_id || '',
      details: {
        ...row.details,
        packaging: source.catalog_packaging || cataloguePackaging(row.details.packaging),
      },
    };
  }
  if (row.catalog_manual === false && row.catalog_action) return { ...row, catalog_action: '' };
  return row;
}
