import { Sparkles, X } from 'lucide-react';
import { useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from '../../app/Auth';
import { useMobileViewport } from '../../lib/useMobileViewport';
import { Button } from '../ui';
import { AssistantChat } from './AssistantChat';
import './AssistantDock.scss';

export function AssistantDock() {
  const auth = useAuth();
  const location = useLocation();
  const mobile = useMobileViewport();
  const [open, setOpen] = useState(false);
  const userId = auth.session?.user.id;
  const requestId = location.pathname.match(/^\/requests\/([A-Za-z0-9_-]+)$/)?.[1];
  if (!userId) return null;

  return (
    <div className={`assistant-dock${mobile ? ' assistant-dock--mobile' : ''}`}>
      {open && (
        <div className="assistant-dock-panel" role="dialog" aria-label="Ассистент Кими">
          <div className="assistant-dock-heading">
            <strong>Кими</strong>
            <button
              type="button"
              className="icon-button"
              aria-label="Закрыть ассистента"
              onClick={() => setOpen(false)}
            >
              <X size={16} />
            </button>
          </div>
          <p className="muted">
            {requestId
              ? 'Ответы по открытой заявке. Кими не меняет данные и не отправляет письма.'
              : 'Ответы по вашим открытым заявкам. Кими не меняет данные и не отправляет письма.'}
          </p>
          <AssistantChat
            scope={requestId ? 'request' : 'desk'}
            contextId={requestId || userId}
          />
        </div>
      )}
      <Button type="button" aria-expanded={open} onClick={() => setOpen((current) => !current)}>
        <Sparkles size={16} /> Кими
      </Button>
    </div>
  );
}
