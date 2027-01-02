import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { StockSourceManagement } from '../pages/StockSourceManagement';

const mocks = vi.hoisted(() => ({ run: vi.fn(), refresh: vi.fn() }));
vi.mock('../lib/hooks', () => ({
  useApi: () => ({
    loading: false,
    refresh: mocks.refresh,
    data: {
      enabled: true,
      settings: {
        every_days: 1,
        refresh_hours: 2,
        pause_seconds: 2,
        priority: 0,
        source_policies: {},
        quality_min_rows: 10,
        quality_loss_ratio: 0.35,
        quality_price_ratio: 0.5,
        quality_quantity_ratio: 10,
      },
      sources: {
        chimmed: { name: 'Химмед', stock_enabled: true, stock_mode: 'active' },
        laverna: { name: 'Лаверна', stock_enabled: false, stock_mode: 'catalog_only' },
      },
      sourceState: { chimmed: { manual_required: true, reason: 'captcha' } },
      configurableSources: ['chimmed'],
      commands: { discovery: {}, refresh: {} },
      refreshSources: ['chimmed'],
      refresh: {},
      runHistory: [],
      changes: [],
      issues: [],
    },
  }),
  useCommand: () => ({ run: mocks.run, busy: false, uncertain: false }),
}));

describe('Управление проверками поставщиков', () => {
  it('поддерживает адресное возобновление после ручной проверки и независимый импорт файла', async () => {
    mocks.run.mockResolvedValue({ changed: true });
    const changed = vi.fn();
    render(<StockSourceManagement onChange={changed} />);
    fireEvent.change(screen.getByLabelText('Поставщик'), { target: { value: 'chimmed' } });
    expect(screen.getByText(/Требуется ручная проверка доступа/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Возобновить после ручной проверки' }));
    await waitFor(() =>
      expect(mocks.run).toHaveBeenCalledWith('/stock-catalog/management', {
        action: 'run',
        source: 'chimmed',
      }),
    );
    expect(changed).toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Поставщик'), { target: { value: 'laverna' } });
    expect(screen.getByRole('button', { name: 'Запустить полный обход' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Разрешить импорт выгрузок' }));
    await waitFor(() =>
      expect(mocks.run).toHaveBeenCalledWith('/stock-catalog/management', {
        action: 'configure',
        source: 'laverna',
        feed_enabled: true,
      }),
    );
  });
});
