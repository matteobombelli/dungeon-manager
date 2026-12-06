import { useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { APP_BASE } from "../../shared/api";
import { ApiError } from "../api/client";
import { useAuth } from "../auth/AuthProvider";

export default function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from ?? "/campaigns";
  // The MCP connector's consent page sends a signed-out user here with its own address to return to.
  // It is served by the worker, not this app, so only that one path is honoured and it is a full navigation.
  const next = new URLSearchParams(location.search).get("next");
  const consent = next?.startsWith(`${APP_BASE}/authorize?`) ? next : null;

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(email, password);
      if (consent) window.location.assign(consent);
      else navigate(from, { replace: true });
    } catch (err) {
      setError(loginError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page page--centre">
      <form className="card card--auth" onSubmit={onSubmit}>
        <h1>Log in</h1>
        <input
          type="email"
          placeholder="Email"
          aria-label="Email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <input
          type="password"
          placeholder="Password"
          aria-label="Password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {error && <p className="form__error">{error}</p>}
        <button type="submit" className="button--primary" disabled={busy}>
          {busy ? "Logging in…" : "Log in"}
        </button>
        <p className="muted">
          No account? <Link to="/register">Register</Link>
        </p>
      </form>
    </main>
  );
}

function loginError(err: unknown): string {
  if (!(err instanceof ApiError)) return "Something went wrong. Try again.";
  if (err.status === 401) return "Invalid email or password";
  if (err.status === 400) return "Check your input";
  return err.message;
}
