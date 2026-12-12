import { ArrowRight, FlaskConical } from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '../app/Auth';
import { Button, ErrorBox } from '../components/ui';
export function Login() {
  const auth = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await auth.login(email, password, otp);
    } catch (error) {
      setError(error);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="login-page">
      <main className="login-form-area">
        <a className="brand" href="/">
          <span className="brand-symbol">
            <FlaskConical size={23} />
          </span>
          <span>
            реактив<span className="brand-crm"> CRM</span>
          </span>
        </a>
        <form onSubmit={submit} className="login-form">
          <h1>Вход в CRM</h1>
          <ErrorBox error={error} />
          <label htmlFor="email">Рабочая почта</label>
          <input
            id="email"
            type="email"
            autoComplete="username"
            placeholder="you@company.ru"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          <label htmlFor="password">Пароль</label>
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            placeholder="Введите пароль"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <details className="otp-details">
            <summary>Использовать двухфакторный код</summary>
            <label htmlFor="otp">Код из приложения</label>
            <input
              id="otp"
              autoComplete="one-time-code"
              inputMode="numeric"
              maxLength={6}
              value={otp}
              onChange={(e) => setOtp(e.target.value)}
            />
          </details>
          <Button busy={busy} type="submit">
            Войти в CRM
            <ArrowRight size={18} />
          </Button>
          <p className="login-help">Доступ выдаёт администратор вашей организации.</p>
        </form>
      </main>
    </div>
  );
}
