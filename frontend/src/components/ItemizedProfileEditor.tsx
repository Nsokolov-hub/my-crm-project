import { useState } from 'react';
import { DirectorySelect } from './Form';
import { Button, ErrorBox, Loading, Modal } from './ui';
import { ApiError } from '../lib/api';
import { today } from '../lib/format';
import { useApi, useCommand, useDirtyProtection } from '../lib/hooks';
import type { Entity, Field, Page } from '../lib/types';
import './FinancialProfileEditor.scss';

type CustomsRule = {
  product_group_slug: string;
  type: 'PERCENTAGE' | 'NONE';
  value: string;
};
type FixedGroupFee = { product_group_slug: string; amount: string };
// Profiles published before 5 October 2026 may also hold FIXED_GROUP rules.
type StoredCustomsRule = Omit<CustomsRule, 'type'> & { type: CustomsRule['type'] | 'FIXED_GROUP' };
type FeeBracket = {
  from_amount: string;
  to_amount: string | null;
  fee: string;
  valid_from?: string | null;
  valid_to?: string | null;
};
type ProfileExpense = {
  name: string;
  amount: string;
  currency: string;
  method: string;
  basis: string;
  stage: string;
  calculation_type: string;
  percent_base: string | null;
  brackets: Record<string, unknown>[];
  include_in_cost: boolean;
  include_in_cash: boolean;
};
type ProfileRate = {
  currency: string;
  management_per_unit: string;
  quoted_units: string;
  date: string;
  source: string;
  reason: string;
};
type ItemizedDefinition = {
  methodology: 'itemized_v2';
  management_currency: 'RUB';
  sale_currency: 'RUB';
  currency_precision: Record<string, number>;
  rounding: 'half_up' | 'half_even' | 'down';
  import_country_id: string | null;
  vat_rate: string;
  vat_deduction_mode: boolean;
  financing_annual_rate: string;
  day_basis: number;
  financing_start_event: 'delivery' | 'shipment' | 'invoice';
  default_markup_coefficient: string;
  minimum_profitability_percent?: string | null;
  default_bonus_coefficient: string;
  bonus_withdrawal_percent: string;
  round_sale_up_to_ruble: boolean;
  default_expenses: ProfileExpense[];
  exchange_rates: ProfileRate[];
  customs_rules: CustomsRule[];
  customs_fee_brackets: FeeBracket[];
  customs_fee_overrides: FixedGroupFee[];
  tax_category: string;
  template: { title: string; show_cas: boolean; show_manufacturer: boolean };
  [key: string]: unknown;
};
type ProductGroup = Entity & { name: string; slug: string };
const countryField: Field = {
  name: 'import_country_id',
  label: 'Страна ввоза',
  type: 'select',
  source: '/countries',
  required: true,
  create: {
    title: 'Новая страна',
    endpoint: '/countries',
    fields: [
      { name: 'name', label: 'Название страны', required: true },
      {
        name: 'iso2',
        label: 'Код ISO 2',
        required: true,
        help: 'Две заглавные латинские буквы, например IN.',
      },
    ],
  },
};
const groupNames: Record<string, string> = {
  reference_standards: 'Стандартные образцы',
  reagents: 'Реактивы',
  columns: 'Колонки',
  equipment: 'Оборудование',
  lab_glassware: 'Лабораторная посуда',
  other: 'Другое',
};
const decimal = /^\d+(?:[.,]\d+)?$/;

/**
 * A fixed amount per group is a customs fee, never a duty. Old profiles record the 73 800 ₽ of
 * columns as a FIXED_GROUP duty; a new version keeps the amount as the group's fixed fee, unless
 * the profile already sets one, and the group gets no duty.
 */
export function customsWithFixedFees(
  rules: StoredCustomsRule[],
  fees: FixedGroupFee[],
): { customs_rules: CustomsRule[]; customs_fee_overrides: FixedGroupFee[] } {
  const moved = rules
    .filter((rule) => rule.type === 'FIXED_GROUP')
    .filter((rule) => !fees.some((fee) => fee.product_group_slug === rule.product_group_slug))
    .map((rule) => ({ product_group_slug: rule.product_group_slug, amount: rule.value }));
  return {
    customs_rules: rules.map(({ type, ...rule }) =>
      type === 'FIXED_GROUP' ? { ...rule, type: 'NONE', value: '0' } : { ...rule, type },
    ),
    customs_fee_overrides: [...fees, ...moved],
  };
}

export function ItemizedProfileEditor({
  initial,
  onClose,
  onSuccess,
}: {
  initial?: Entity;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const example = useApi<{ definition: ItemizedDefinition }>(
    initial ? null : '/profiles/example-v2',
  );
  if (!initial && !example.data) {
    return (
      <Modal title="Новый профиль расчёта" wide onClose={onClose}>
        <div className="form-body">
          <ErrorBox error={example.error} retry={example.refresh} />
          {example.loading && <Loading />}
        </div>
      </Modal>
    );
  }
  const raw = (initial?.definition || example.data?.definition) as ItemizedDefinition;
  const hiddenRules = !Array.isArray(raw.customs_rules) || !Array.isArray(raw.customs_fee_brackets);
  const definition = {
    ...raw,
    bonus_withdrawal_percent: String(raw.bonus_withdrawal_percent ?? '16'),
    round_sale_up_to_ruble: raw.round_sale_up_to_ruble !== false,
    ...customsWithFixedFees(
      Array.isArray(raw.customs_rules) ? raw.customs_rules : [],
      Array.isArray(raw.customs_fee_overrides) ? raw.customs_fee_overrides : [],
    ),
    customs_fee_brackets: Array.isArray(raw.customs_fee_brackets) ? raw.customs_fee_brackets : [],
    default_expenses: Array.isArray(raw.default_expenses) ? raw.default_expenses : [],
    exchange_rates: Array.isArray(raw.exchange_rates) ? raw.exchange_rates : [],
  };
  return (
    <ItemizedProfileForm
      initial={initial}
      startingDefinition={definition}
      hiddenRules={hiddenRules}
      onClose={onClose}
      onSuccess={onSuccess}
    />
  );
}

function ItemizedProfileForm({
  initial,
  startingDefinition,
  hiddenRules,
  onClose,
  onSuccess,
}: {
  initial?: Entity;
  startingDefinition: ItemizedDefinition;
  hiddenRules: boolean;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [name, setName] = useState(String(initial?.name || ''));
  const [effectiveUntil, setEffectiveUntil] = useState('');
  const [reason, setReason] = useState('');
  const [definition, setDefinition] = useState<ItemizedDefinition>(startingDefinition);
  const [confirmed, setConfirmed] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [validation, setValidation] = useState('');
  const groups = useApi<Page<ProductGroup>>('/product-groups?page_size=100');
  const expenseTypes = useApi<Page<Entity>>('/expense-types?page_size=100');
  const [expenseTypeId, setExpenseTypeId] = useState('');
  const operation = useCommand();
  const example2026 = useApi<{ definition: ItemizedDefinition }>('/profiles/example-v2');
  useDirtyProtection(dirty);
  const readonlyProfile = hiddenRules;

  function update(patch: Partial<ItemizedDefinition>) {
    setDefinition((current) => ({ ...current, ...patch }));
    setDirty(true);
    setConfirmed(false);
    setValidation('');
  }
  function changeRule(index: number, patch: Partial<CustomsRule>) {
    update({
      customs_rules: definition.customs_rules.map((row, n) => {
        if (n !== index) return row;
        const next = { ...row, ...patch };
        // «Без пошлины» has no rate; a rate typed into it means a percentage duty.
        if (patch.type === 'NONE') next.value = '0';
        else if (
          patch.value !== undefined &&
          next.type === 'NONE' &&
          Number(patch.value.replace(',', '.')) > 0
        )
          next.type = 'PERCENTAGE';
        return next;
      }),
    });
  }
  const groupOptions =
    groups.data?.items ||
    Object.entries(groupNames).map(([slug, name]) => ({ id: slug, slug, name }));
  const groupLabel = (slug: string) =>
    String(groupOptions.find((group) => group.slug === slug)?.name || groupNames[slug] || slug);
  function changeBracket(index: number, patch: Partial<FeeBracket>) {
    update({
      customs_fee_brackets: definition.customs_fee_brackets.map((row, n) =>
        n === index ? { ...row, ...patch } : row,
      ),
    });
  }
  function addExpenseType() {
    const row = expenseTypes.data?.items.find((item) => item.id === expenseTypeId);
    if (!row) return;
    const name = String(row.name || '');
    if (definition.default_expenses.some((item) => item.name === name)) {
      setValidation('Этот расход уже добавлен в профиль.');
      return;
    }
    update({
      default_expenses: [
        ...definition.default_expenses,
        {
          name,
          amount: String(row.default_value || '0'),
          currency: String(row.currency_code || 'RUB'),
          method: String(row.distribution_method || 'BY_QUANTITY'),
          basis: 'Профиль расчёта',
          stage: String(row.stage || 'GENERAL'),
          calculation_type: String(row.calculation_type || 'FIXED'),
          percent_base: row.percent_base ? String(row.percent_base) : null,
          brackets: Array.isArray(row.brackets) ? (row.brackets as Record<string, unknown>[]) : [],
          include_in_cost: row.include_in_cost !== false,
          include_in_cash: row.include_in_cash !== false,
        },
      ],
    });
    setExpenseTypeId('');
  }
  function close() {
    if (operation.busy) return;
    if (!dirty || window.confirm('Есть несохранённые изменения. Закрыть профиль?')) onClose();
  }
  function check(): string {
    if (readonlyProfile) return 'Нет доступа к таможенным правилам исходного профиля.';
    if (!name.trim()) return 'Укажите название профиля.';
    if (!definition.import_country_id) return 'Выберите страну ввоза из справочника.';
    if (!reason.trim() || reason.trim().length < 3)
      return 'Укажите основание изменения — не менее трёх символов.';
    if (effectiveUntil && effectiveUntil < today())
      return 'Дата окончания не может быть раньше текущей даты.';
    if (!decimal.test(definition.vat_rate)) return 'Проверьте ставку НДС.';
    if (!decimal.test(definition.financing_annual_rate)) return 'Проверьте финансовую ставку.';
    if (
      !Number.isInteger(definition.day_basis) ||
      definition.day_basis < 1 ||
      definition.day_basis > 366
    )
      return 'База дней должна быть целым числом от 1 до 366.';
    if (
      !decimal.test(definition.default_markup_coefficient) ||
      Number(definition.default_markup_coefficient.replace(',', '.')) <= 0
    )
      return 'Наценка должна быть положительным коэффициентом.';
    const minimumProfitability = definition.minimum_profitability_percent?.trim();
    if (
      minimumProfitability &&
      (!/^\d+(?:[.,]\d{1,2})?$/.test(minimumProfitability) ||
        Number(minimumProfitability.replace(',', '.')) > 100)
    )
      return 'Укажите порог рентабельности от 0 до 100% с точностью до двух знаков.';
    if (
      !decimal.test(definition.default_bonus_coefficient || '1') ||
      Number((definition.default_bonus_coefficient || '1').replace(',', '.')) < 1
    )
      return 'Бонус должен быть коэффициентом не меньше 1.';
    if (
      !decimal.test(definition.bonus_withdrawal_percent) ||
      Number(definition.bonus_withdrawal_percent.replace(',', '.')) > 100
    )
      return 'Комиссия за вывод бонуса должна быть от 0 до 100%.';
    const slugs = definition.customs_rules.map((row) => row.product_group_slug);
    const unchosen = slugs.findIndex((slug) => !slug);
    if (unchosen >= 0) return `Выберите товарную группу в таможенном правиле №${unchosen + 1}.`;
    const repeated = slugs.find((slug, index) => slugs.indexOf(slug) !== index);
    if (repeated)
      return `Группа «${groupLabel(repeated)}» указана в нескольких таможенных правилах — оставьте одно.`;
    if (definition.customs_rules.some((row) => !decimal.test(row.value)))
      return 'Проверьте значения таможенных правил.';
    if (
      !definition.customs_fee_brackets.length ||
      definition.customs_fee_brackets.some(
        (row) =>
          !decimal.test(row.from_amount) ||
          !decimal.test(row.fee) ||
          (row.to_amount !== null &&
            row.to_amount !== '' &&
            (!decimal.test(row.to_amount) ||
              Number(row.from_amount.replace(',', '.')) >
                Number(row.to_amount.replace(',', '.')))) ||
          Boolean(row.valid_from && row.valid_to && row.valid_to < row.valid_from),
      )
    )
      return 'Укажите корректные диапазоны таможенного сбора.';
    if (!definition.template.title.trim()) return 'Укажите название коммерческого предложения.';
    if (definition.default_expenses.some((row) => !row.name.trim() || !decimal.test(row.amount)))
      return 'Проверьте начальные расходы профиля.';
    if (
      new Set(definition.exchange_rates.map((row) => row.currency)).size !==
        definition.exchange_rates.length ||
      definition.exchange_rates.some(
        (row) =>
          !/^[A-Z]{3}$/.test(row.currency) ||
          row.currency === 'RUB' ||
          !decimal.test(row.management_per_unit) ||
          Number(row.management_per_unit.replace(',', '.')) <= 0 ||
          !decimal.test(row.quoted_units) ||
          Number(row.quoted_units.replace(',', '.')) <= 0 ||
          !row.date ||
          !row.source.trim(),
      )
    )
      return 'Проверьте курсы валют, даты и источники.';
    if (!confirmed) return 'Подтвердите проверку ставок и правил для вашей компании.';
    return '';
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const problem = check();
    setValidation(problem);
    if (problem) return;
    try {
      const body = {
        name: name.trim(),
        effective_from: today(),
        effective_until: effectiveUntil || null,
        reason: reason.trim(),
        ...(initial ? { previous_id: initial.id } : {}),
        definition: {
          ...definition,
          vat_rate: definition.vat_rate.replace(',', '.'),
          financing_annual_rate: definition.financing_annual_rate.replace(',', '.'),
          default_markup_coefficient: definition.default_markup_coefficient.replace(',', '.'),
          minimum_profitability_percent:
            definition.minimum_profitability_percent?.trim().replace(',', '.') || null,
          default_bonus_coefficient: (definition.default_bonus_coefficient || '1').replace(
            ',',
            '.',
          ),
          bonus_withdrawal_percent: definition.bonus_withdrawal_percent.replace(',', '.'),
          customs_fee_overrides: definition.customs_fee_overrides.map((row) => ({
            ...row,
            amount: row.amount.replace(',', '.'),
          })),
          customs_rules: definition.customs_rules.map((row) => ({
            ...row,
            value: row.value.replace(',', '.'),
          })),
          customs_fee_brackets: definition.customs_fee_brackets.map((row) => ({
            from_amount: row.from_amount.replace(',', '.'),
            to_amount: row.to_amount ? row.to_amount.replace(',', '.') : null,
            fee: row.fee.replace(',', '.'),
            valid_from: row.valid_from || null,
            valid_to: row.valid_to || null,
          })),
          default_expenses: definition.default_expenses.map((row) => ({
            ...row,
            amount: row.amount.replace(',', '.'),
          })),
          exchange_rates: definition.exchange_rates.map((row) => ({
            ...row,
            management_per_unit: row.management_per_unit.replace(',', '.'),
            quoted_units: row.quoted_units.replace(',', '.'),
          })),
        },
      };
      const result = await operation.run<Entity>('/profiles', body, 'POST', true);
      if (result) {
        setDirty(false);
        onSuccess();
      }
    } catch (error) {
      if (error instanceof ApiError && error.field) setValidation(error.message);
    }
  }

  return (
    <Modal
      title={initial ? 'Новая версия профиля расчёта' : 'Новый профиль расчёта'}
      wide
      onClose={close}
    >
      <form noValidate onSubmit={(event) => void submit(event)}>
        <div className="form-body profile-editor itemized-profile-editor">
          <div className="info-note">
            Параметры 5%, 73 800 ₽, 4 997 ₽ и НДС 22% взяты из ТЗ. Проверьте их на контрольном
            примере перед публикацией профиля. Для базы свыше 500 000 ₽ добавьте согласованные
            диапазоны сбора.
          </div>
          <ErrorBox
            error={
              operation.error || groups.error || (validation ? new Error(validation) : undefined)
            }
          />
          <section className="profile-section">
            <h3>Профиль и страна ввоза</h3>
            <div className="form-grid">
              <label className="field wide">
                Название *
                <input
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value);
                    setDirty(true);
                  }}
                />
              </label>
              <div className="field">
                <label htmlFor="field-import_country_id">Страна ввоза *</label>
                <DirectorySelect
                  field={countryField}
                  value={definition.import_country_id || ''}
                  onChange={(value) => update({ import_country_id: String(value) || null })}
                />
              </div>
              <label className="field">
                Действует по
                <input
                  type="date"
                  value={effectiveUntil}
                  onChange={(event) => {
                    setEffectiveUntil(event.target.value);
                    setDirty(true);
                  }}
                />
              </label>
              <label className="field wide">
                Основание изменения *
                <textarea
                  value={reason}
                  onChange={(event) => {
                    setReason(event.target.value);
                    setDirty(true);
                  }}
                />
              </label>
            </div>
          </section>
          <section className="profile-section">
            <h3>Налоги, финансирование и наценка</h3>
            <div className="form-grid">
              <label className="field">
                Ставка НДС, %
                <input
                  inputMode="decimal"
                  value={definition.vat_rate}
                  onChange={(event) => update({ vat_rate: event.target.value })}
                />
              </label>
              <label className="field">
                Ставка финансирования, % годовых
                <input
                  inputMode="decimal"
                  value={definition.financing_annual_rate}
                  onChange={(event) => update({ financing_annual_rate: event.target.value })}
                />
              </label>
              <label className="field">
                База дней
                <input
                  type="number"
                  min={1}
                  max={366}
                  value={definition.day_basis}
                  onChange={(event) => update({ day_basis: Number(event.target.value) })}
                />
              </label>
              <label className="field">
                Событие начала отсрочки
                <select
                  value={definition.financing_start_event}
                  onChange={(event) =>
                    update({
                      financing_start_event: event.target
                        .value as ItemizedDefinition['financing_start_event'],
                    })
                  }
                >
                  <option value="delivery">Поставка</option>
                  <option value="shipment">Отгрузка</option>
                  <option value="invoice">Счёт</option>
                </select>
              </label>
              <label className="field">
                Наценка по умолчанию, коэффициент
                <input
                  inputMode="decimal"
                  value={definition.default_markup_coefficient}
                  onChange={(event) => update({ default_markup_coefficient: event.target.value })}
                />
              </label>
              <label className="field">
                Порог рентабельности, %
                <input
                  inputMode="decimal"
                  value={definition.minimum_profitability_percent ?? ''}
                  onChange={(event) =>
                    update({ minimum_profitability_percent: event.target.value })
                  }
                />
                <small>При пустом пороге расчёт предупреждает об убытке.</small>
              </label>
              <label className="field">
                Бонус по умолчанию, коэффициент
                <input
                  inputMode="decimal"
                  value={definition.default_bonus_coefficient || '1'}
                  onChange={(event) => update({ default_bonus_coefficient: event.target.value })}
                />
              </label>
              <label className="field">
                Комиссия за вывод бонуса, %
                <input
                  inputMode="decimal"
                  value={definition.bonus_withdrawal_percent}
                  onChange={(event) => update({ bonus_withdrawal_percent: event.target.value })}
                />
              </label>
              <label className="field">
                Округление
                <select
                  value={definition.rounding}
                  onChange={(event) =>
                    update({ rounding: event.target.value as ItemizedDefinition['rounding'] })
                  }
                >
                  <option value="half_up">0,5 в большую сторону</option>
                  <option value="half_even">К ближайшему чётному</option>
                  <option value="down">Вниз</option>
                </select>
              </label>
              <label className="profile-confirmation wide">
                <input
                  type="checkbox"
                  checked={definition.vat_deduction_mode}
                  onChange={(event) => update({ vat_deduction_mode: event.target.checked })}
                />
                Учитывать вычет входного НДС
              </label>
              <label className="profile-confirmation wide">
                <input
                  type="checkbox"
                  checked={definition.round_sale_up_to_ruble}
                  onChange={(event) => update({ round_sale_up_to_ruble: event.target.checked })}
                />
                Округлять цену за штуку с НДС вверх до рубля
              </label>
            </div>
          </section>
          <section className="profile-section">
            <h3>Курсы закупочных валют к рублю</h3>
            <p>
              Курсы сохраняются в версии профиля. Новый расчёт автоматически зафиксирует их снимок.
            </p>
            <div className="itemized-rule-list">
              {definition.exchange_rates.map((rate, index) => (
                <div className="itemized-rule" key={index}>
                  <label className="field">
                    Валюта
                    <input
                      maxLength={3}
                      value={rate.currency}
                      onChange={(event) =>
                        update({
                          exchange_rates: definition.exchange_rates.map((row, n) =>
                            n === index
                              ? { ...row, currency: event.target.value.toUpperCase() }
                              : row,
                          ),
                        })
                      }
                    />
                  </label>
                  <label className="field">
                    Курс, ₽
                    <input
                      inputMode="decimal"
                      value={rate.management_per_unit}
                      onChange={(event) =>
                        update({
                          exchange_rates: definition.exchange_rates.map((row, n) =>
                            n === index ? { ...row, management_per_unit: event.target.value } : row,
                          ),
                        })
                      }
                    />
                  </label>
                  <label className="field">
                    За единиц
                    <input
                      inputMode="decimal"
                      value={rate.quoted_units}
                      onChange={(event) =>
                        update({
                          exchange_rates: definition.exchange_rates.map((row, n) =>
                            n === index ? { ...row, quoted_units: event.target.value } : row,
                          ),
                        })
                      }
                    />
                  </label>
                  <label className="field">
                    Дата
                    <input
                      type="date"
                      value={rate.date}
                      onChange={(event) =>
                        update({
                          exchange_rates: definition.exchange_rates.map((row, n) =>
                            n === index ? { ...row, date: event.target.value } : row,
                          ),
                        })
                      }
                    />
                  </label>
                  <label className="field">
                    Источник
                    <input
                      value={rate.source}
                      onChange={(event) =>
                        update({
                          exchange_rates: definition.exchange_rates.map((row, n) =>
                            n === index ? { ...row, source: event.target.value } : row,
                          ),
                        })
                      }
                    />
                  </label>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() =>
                      update({
                        exchange_rates: definition.exchange_rates.filter((_, n) => n !== index),
                      })
                    }
                  >
                    Удалить
                  </Button>
                </div>
              ))}
            </div>
            <Button
              type="button"
              variant="secondary"
              onClick={() =>
                update({
                  exchange_rates: [
                    ...definition.exchange_rates,
                    {
                      currency: '',
                      management_per_unit: '',
                      quoted_units: '1',
                      date: today(),
                      source: '',
                      reason: 'Профиль расчёта',
                    },
                  ],
                })
              }
            >
              + Добавить курс
            </Button>
          </section>
          <section className="profile-section">
            <h3>Таможенные правила по группам</h3>
            <Button
              type="button"
              variant="secondary"
              disabled={!example2026.data}
              onClick={() => {
                const defaults = example2026.data!.definition;
                const custom = definition.customs_rules.filter(
                  (row) =>
                    !defaults.customs_rules.some(
                      (rule) => rule.product_group_slug === row.product_group_slug,
                    ),
                );
                const customFees = definition.customs_fee_overrides.filter(
                  (row) =>
                    !defaults.customs_fee_overrides.some(
                      (fee) => fee.product_group_slug === row.product_group_slug,
                    ),
                );
                update({
                  customs_rules: [...defaults.customs_rules, ...custom],
                  customs_fee_brackets: defaults.customs_fee_brackets,
                  customs_fee_overrides: [...defaults.customs_fee_overrides, ...customFees],
                  vat_deduction_mode: true,
                });
              }}
            >
              Применить ставки 2026: шкала, колонки и штаммы
            </Button>
            <p>
              Изменения сохраняются новой версией профиля. Для новых расчётов опубликуйте эту
              версию. Фиксированная сумма на группу, например 73 800 ₽ на колонки, — это таможенный
              сбор, а не пошлина: она задаётся ниже, в фиксированном сборе по группам.
            </p>
            <div className="itemized-rule-list">
              {definition.customs_rules.map((rule, index) => (
                <div className="itemized-rule" key={index}>
                  <label className="field">
                    Товарная группа
                    <select
                      aria-label={`Товарная группа правила ${index + 1}`}
                      value={rule.product_group_slug}
                      aria-invalid={!rule.product_group_slug}
                      onChange={(event) =>
                        changeRule(index, { product_group_slug: event.target.value })
                      }
                    >
                      {/* Without it a new rule showed the first group, «Другое», but had none. */}
                      <option value="" disabled>
                        Выберите группу
                      </option>
                      {groupOptions.map((group) => (
                        <option key={group.slug} value={group.slug}>
                          {group.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    Правило
                    <select
                      aria-label={`Правило ${index + 1}`}
                      value={rule.type}
                      onChange={(event) =>
                        changeRule(index, { type: event.target.value as CustomsRule['type'] })
                      }
                    >
                      <option value="PERCENTAGE">Процент</option>
                      <option value="NONE">Без пошлины</option>
                    </select>
                  </label>
                  <label className="field">
                    Ставка, %
                    <input
                      aria-label={`Ставка правила ${index + 1}`}
                      inputMode="decimal"
                      value={rule.value}
                      onChange={(event) => changeRule(index, { value: event.target.value })}
                    />
                  </label>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() =>
                      update({
                        customs_rules: definition.customs_rules.filter((_, n) => n !== index),
                      })
                    }
                  >
                    Удалить
                  </Button>
                </div>
              ))}
            </div>
            <Button
              type="button"
              variant="secondary"
              onClick={() =>
                update({
                  customs_rules: [
                    ...definition.customs_rules,
                    { product_group_slug: '', type: 'PERCENTAGE', value: '0' },
                  ],
                })
              }
            >
              + Добавить правило
            </Button>
          </section>
          <section className="profile-section">
            <h3>Таможенный сбор по диапазонам</h3>
            <div className="itemized-rule-list">
              {definition.customs_fee_brackets.map((bracket, index) => (
                <div className="itemized-rule" key={index}>
                  <label className="field">
                    От, ₽
                    <input
                      inputMode="decimal"
                      value={bracket.from_amount}
                      onChange={(event) =>
                        changeBracket(index, { from_amount: event.target.value })
                      }
                    />
                  </label>
                  <label className="field">
                    До, ₽ (пусто — без предела)
                    <input
                      inputMode="decimal"
                      value={bracket.to_amount || ''}
                      onChange={(event) => changeBracket(index, { to_amount: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    Сбор, ₽
                    <input
                      inputMode="decimal"
                      value={bracket.fee}
                      onChange={(event) => changeBracket(index, { fee: event.target.value })}
                    />
                  </label>
                  <label className="field">
                    Действует с
                    <input
                      type="date"
                      value={bracket.valid_from || ''}
                      onChange={(event) =>
                        changeBracket(index, { valid_from: event.target.value || null })
                      }
                    />
                  </label>
                  <label className="field">
                    Действует по
                    <input
                      type="date"
                      value={bracket.valid_to || ''}
                      onChange={(event) =>
                        changeBracket(index, { valid_to: event.target.value || null })
                      }
                    />
                  </label>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() =>
                      update({
                        customs_fee_brackets: definition.customs_fee_brackets.filter(
                          (_, n) => n !== index,
                        ),
                      })
                    }
                  >
                    Удалить
                  </Button>
                </div>
              ))}
            </div>
            <Button
              type="button"
              variant="secondary"
              onClick={() =>
                update({
                  customs_fee_brackets: [
                    ...definition.customs_fee_brackets,
                    { from_amount: '', to_amount: '', fee: '' },
                  ],
                })
              }
            >
              + Добавить диапазон
            </Button>
          </section>
          <section className="profile-section">
            <h3>Фиксированный сбор по отдельным группам</h3>
            <p>
              Этот сбор заменяет прогрессивный для выбранной группы и распределяется только между её
              позициями.
            </p>
            {definition.customs_fee_overrides.map((rule, index) => (
              <div className="itemized-rule" key={index}>
                <label>
                  Группа
                  <select
                    value={rule.product_group_slug}
                    onChange={(e) =>
                      update({
                        customs_fee_overrides: definition.customs_fee_overrides.map((r, i) =>
                          i === index ? { ...r, product_group_slug: e.target.value } : r,
                        ),
                      })
                    }
                  >
                    <option value="">Выберите</option>
                    {groups.data?.items.map((group) => (
                      <option key={group.id} value={group.slug}>
                        {group.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Сбор на группу, ₽
                  <input
                    value={rule.amount}
                    onChange={(e) =>
                      update({
                        customs_fee_overrides: definition.customs_fee_overrides.map((r, i) =>
                          i === index ? { ...r, amount: e.target.value } : r,
                        ),
                      })
                    }
                  />
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() =>
                    update({
                      customs_fee_overrides: definition.customs_fee_overrides.filter(
                        (_, i) => i !== index,
                      ),
                    })
                  }
                >
                  Удалить
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="secondary"
              onClick={() =>
                update({
                  customs_fee_overrides: [
                    ...definition.customs_fee_overrides,
                    { product_group_slug: '', amount: '0' },
                  ],
                })
              }
            >
              Добавить фиксированный сбор
            </Button>
          </section>
          <section className="profile-section">
            <h3>Начальные расходы профиля</h3>
            <p>
              Эти статьи появятся в каждом новом расчёте и останутся доступными для изменения или
              удаления.
            </p>
            <div className="inline-actions">
              <select
                aria-label="Вид расхода"
                value={expenseTypeId}
                onChange={(event) => setExpenseTypeId(event.target.value)}
              >
                <option value="">Выберите вид расхода</option>
                {(expenseTypes.data?.items || []).map((row) => (
                  <option key={row.id} value={row.id}>
                    {String(row.name)}
                  </option>
                ))}
              </select>
              <Button
                type="button"
                variant="secondary"
                disabled={!expenseTypeId}
                onClick={addExpenseType}
              >
                Добавить из справочника
              </Button>
            </div>
            {Boolean(expenseTypes.error) && (
              <p className="field-error">Не удалось загрузить виды расходов.</p>
            )}
            <div className="itemized-rule-list">
              {definition.default_expenses.map((expense, index) => (
                <div className="itemized-rule" key={`${expense.name}-${index}`}>
                  <strong>{expense.name}</strong>
                  <label className="field">
                    {expense.calculation_type === 'PERCENTAGE' ? 'Ставка, %' : 'Сумма'}
                    <input
                      inputMode="decimal"
                      value={expense.amount}
                      onChange={(event) =>
                        update({
                          default_expenses: definition.default_expenses.map((row, n) =>
                            n === index ? { ...row, amount: event.target.value } : row,
                          ),
                        })
                      }
                    />
                  </label>
                  <span>
                    {expense.currency} · {expense.method}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() =>
                      update({
                        default_expenses: definition.default_expenses.filter((_, n) => n !== index),
                      })
                    }
                  >
                    Удалить
                  </Button>
                </div>
              ))}
            </div>
          </section>
          <section className="profile-section">
            <h3>Коммерческое предложение</h3>
            <label className="field wide">
              Название документа
              <input
                value={definition.template.title}
                onChange={(event) =>
                  update({ template: { ...definition.template, title: event.target.value } })
                }
              />
            </label>
            <label className="profile-confirmation">
              <input
                type="checkbox"
                checked={definition.template.show_cas}
                onChange={(event) =>
                  update({ template: { ...definition.template, show_cas: event.target.checked } })
                }
              />
              Показывать CAS
            </label>
          </section>
          <label className="profile-confirmation">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            Я проверил ставки и правила расчёта для своей компании
          </label>
        </div>
        <div className="modal-footer">
          <Button type="button" variant="secondary" onClick={close}>
            Отмена
          </Button>
          <Button type="submit" busy={operation.busy}>
            Сохранить черновик
          </Button>
        </div>
      </form>
    </Modal>
  );
}
