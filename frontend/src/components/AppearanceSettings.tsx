import { useState } from 'react';
import { useAuth } from '../app/Auth';
import type { AppearanceTheme } from '../lib/types';
import { Button, ErrorBox, Section } from './ui';

export function AppearanceSettings() {
  const { session, saveAppearance } = useAuth();
  const current = session?.appearance_theme ?? 'basic';
  const [selection, setSelection] = useState<AppearanceTheme>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const theme = selection ?? current;

  async function save() {
    setBusy(true);
    setError(undefined);
    try {
      await saveAppearance(theme);
      setSelection(undefined);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="Оформление">
      <form
        className="form-body"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && theme !== current) void save();
        }}
      >
        <div className="theme-pick" role="group" aria-label="Предпросмотр темы">
          <button
            type="button"
            disabled={busy}
            className={`theme-pick-card${theme === 'basic' ? ' is-selected' : ''}`}
            onClick={() => setSelection('basic')}
          >
            <span className="theme-swatch theme-swatch-dark" aria-hidden="true">
              <span className="theme-swatch-side" />
              <span className="theme-swatch-body" />
            </span>
            <strong>Тёмная тема</strong>
            <small>Тёмно-синий фон, мятный акцент</small>
          </button>
          <button
            type="button"
            disabled={busy}
            className={`theme-pick-card${theme === 'custom' ? ' is-selected' : ''}`}
            onClick={() => setSelection('custom')}
          >
            <span className="theme-swatch theme-swatch-light" aria-hidden="true">
              <span className="theme-swatch-side" />
              <span className="theme-swatch-body" />
            </span>
            <strong>Светлая тема</strong>
            <small>Светлый интерфейс, изумрудный акцент</small>
          </button>
        </div>
        <div className="appearance-settings">
          <label className="field">
            Вариант оформления
            <select
              value={theme}
              disabled={busy}
              onChange={(event) =>
                setSelection(event.target.value === 'custom' ? 'custom' : 'basic')
              }
            >
              <option value="basic">Тёмная · тёмно-синяя с мятным</option>
              <option value="custom">Светлая · с мятным акцентом</option>
            </select>
          </label>
          <Button type="submit" disabled={theme === current} busy={busy}>
            Сохранить оформление
          </Button>
        </div>
        <ErrorBox error={error} />
      </form>
    </Section>
  );
}
