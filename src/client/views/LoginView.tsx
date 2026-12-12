import React, { useEffect, useRef, useState } from 'react';
import {
  Lock,
  Fingerprint,
  ShieldCheck,
  ArrowRight,
  Smartphone,
  QrCode,
  Bell,
  Eye,
  EyeOff,
  AlertTriangle,
} from 'lucide-react';
import { ThemePicker, useTheme } from '../theme';
import { api } from '../api';
import { passkeyError, supportsPasskeys } from '../passkeys';
import { CopyButton, useToast } from '../components/Toast';

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        opts: {
          sitekey: string;
          action?: string;
          theme?: 'light' | 'dark' | 'auto';
          callback?: (token: string) => void;
          'expired-callback'?: () => void;
          'error-callback'?: () => void;
        },
      ) => string;
      reset: (widgetId?: string) => void;
      remove: (widgetId?: string) => void;
    };
    google?: {
      accounts?: {
        id?: {
          initialize: (opts: {
            client_id: string;
            callback: (response: { credential?: string }) => void;
            auto_select?: boolean;
          }) => void;
          renderButton: (
            parent: HTMLElement,
            options: {
              theme?: 'outline' | 'filled_blue' | 'filled_black';
              size?: 'large' | 'medium' | 'small';
              text?: 'signin_with' | 'signup_with' | 'continue_with' | 'signin';
              shape?: 'rectangular' | 'pill' | 'circle' | 'square';
              width?: number;
              locale?: string;
            },
          ) => void;
          cancel?: () => void;
        };
      };
    };
  }
}

interface LoginViewProps {
  appTitle: string;
  passwordConfigured: boolean;
  turnstileSiteKey?: string | null;
  generatedPassword?: string | null;
  googleAuthEnabled?: boolean;
  googleClientId?: string | null;
  onDismissGeneratedPassword?: () => void;
  onSuccess: () => void;
}

export function LoginView({
  appTitle,
  passwordConfigured,
  turnstileSiteKey,
  generatedPassword = null,
  googleAuthEnabled = false,
  googleClientId = null,
  onDismissGeneratedPassword,
  onSuccess,
}: LoginViewProps) {
  const { theme } = useTheme();
  const dark = theme === 'dark';
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showBootstrapPassword, setShowBootstrapPassword] = useState(false);
  const [showForgotHelp, setShowForgotHelp] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState('');
  const [loading, setLoading] = useState(false);
  const [usingPasskey, setUsingPasskey] = useState(false);
  const [googleReady, setGoogleReady] = useState(false);
  const [error, setError] = useState('');
  const widgetContainerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | undefined>(undefined);
  const googleBtnRef = useRef<HTMLDivElement>(null);
  const claimedBootstrapRef = useRef(false);
  const turnstileTokenRef = useRef(turnstileToken);
  const turnstileSiteKeyRef = useRef(turnstileSiteKey);
  const onSuccessRef = useRef(onSuccess);
  const { notify } = useToast();
  const notifyRef = useRef(notify);

  turnstileTokenRef.current = turnstileToken;
  turnstileSiteKeyRef.current = turnstileSiteKey;
  onSuccessRef.current = onSuccess;
  notifyRef.current = notify;

  const canUseGoogle = Boolean(googleAuthEnabled && googleClientId && googleClientId.trim());

  const claimBootstrapOnce = () => {
    if (claimedBootstrapRef.current) return;
    claimedBootstrapRef.current = true;
    void api.claimBootstrapPassword().catch(() => {
      claimedBootstrapRef.current = false;
    });
  };

  useEffect(() => {
    if (generatedPassword) {
      setPassword(generatedPassword);
      const timer = window.setTimeout(() => {
        claimBootstrapOnce();
      }, 200);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [generatedPassword]);

  useEffect(() => {
    if (!turnstileSiteKey) {
      setTurnstileToken('');
      return;
    }

    let cancelled = false;
    const renderWidget = () => {
      if (cancelled || !widgetContainerRef.current || !window.turnstile) return;
      if (widgetIdRef.current) {
        window.turnstile.remove(widgetIdRef.current);
      }
      widgetIdRef.current = window.turnstile.render(widgetContainerRef.current, {
        sitekey: turnstileSiteKey,
        action: 'login',
        theme: dark ? 'dark' : 'light',
        callback: (token) => setTurnstileToken(token),
        'expired-callback': () => setTurnstileToken(''),
        'error-callback': () => setTurnstileToken(''),
      });
    };

    if (window.turnstile) {
      renderWidget();
    } else {
      const existing = document.querySelector<HTMLScriptElement>('script[data-cf-turnstile="1"]');
      if (existing) {
        existing.addEventListener('load', renderWidget, { once: true });
      } else {
        const script = document.createElement('script');
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        script.defer = true;
        script.dataset.cfTurnstile = '1';
        script.addEventListener('load', renderWidget, { once: true });
        document.head.appendChild(script);
      }
    }

    return () => {
      cancelled = true;
      if (widgetIdRef.current && window.turnstile) {
        window.turnstile.remove(widgetIdRef.current);
        widgetIdRef.current = undefined;
      }
    };
  }, [turnstileSiteKey, dark]);

  useEffect(() => {
    const clientId = googleClientId?.trim() || '';
    if (!googleAuthEnabled || !clientId) {
      setGoogleReady(false);
      return;
    }

    let cancelled = false;

    const handleGoogleCredential = async (response: { credential?: string }) => {
      const credential = response?.credential?.trim() || '';
      if (!credential) {
        setError('Không nhận được mã xác thực từ Google. Vui lòng thử lại.');
        return;
      }
      if (turnstileSiteKeyRef.current && !turnstileTokenRef.current) {
        setError('Vui lòng bấm ô xác minh bảo mật trước khi đăng nhập bằng Google.');
        return;
      }
      setLoading(true);
      setError('');
      try {
        await api.loginWithGoogle(credential, turnstileTokenRef.current || undefined);
        notifyRef.current('Đăng nhập bằng Google thành công');
        onSuccessRef.current();
      } catch (err) {
        if (widgetIdRef.current && window.turnstile) {
          window.turnstile.reset(widgetIdRef.current);
          setTurnstileToken('');
        }
        setError(
          err instanceof Error
            ? err.message
            : 'Đăng nhập Google thất bại hoặc email chưa được cấp quyền quản trị.',
        );
      } finally {
        setLoading(false);
      }
    };

    const initGoogleButton = () => {
      const gsi = window.google?.accounts?.id;
      const container = googleBtnRef.current;
      if (cancelled || !gsi || !container) return;
      container.innerHTML = '';
      gsi.initialize({
        client_id: clientId,
        callback: (res) => {
          void handleGoogleCredential(res);
        },
        auto_select: false,
      });
      const targetWidth = Math.min(360, Math.max(240, container.clientWidth || 320));
      gsi.renderButton(container, {
        theme: dark ? 'filled_black' : 'outline',
        size: 'large',
        text: 'signin_with',
        shape: 'rectangular',
        width: targetWidth,
        locale: 'vi',
      });
      setGoogleReady(true);
    };

    if (window.google?.accounts?.id) {
      initGoogleButton();
    } else {
      const existing = document.querySelector<HTMLScriptElement>('script[data-google-gsi="1"]');
      if (existing) {
        existing.addEventListener('load', initGoogleButton, { once: true });
      } else {
        const script = document.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.async = true;
        script.defer = true;
        script.dataset.googleGsi = '1';
        script.addEventListener('load', initGoogleButton, { once: true });
        script.addEventListener(
          'error',
          () => {
            if (!cancelled) {
              setGoogleReady(false);
            }
          },
          { once: true },
        );
        document.head.appendChild(script);
      }
    }

    return () => {
      cancelled = true;
      window.google?.accounts?.id?.cancel?.();
    };
  }, [googleAuthEnabled, googleClientId, dark]);

  const secretCmd = 'pnpm exec wrangler secret put ADMIN_PASSWORD';
  const resetSecretCmd = 'pnpm exec wrangler secret put ADMIN_PASSWORD --name pay-personal';
  const resetD1Sql =
    "DELETE FROM settings WHERE key = 'admin_password_hash'; INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('generated_admin_password', 'MatKhauTam_2026!', datetime('now')), ('generated_admin_password_claimed', 'true', datetime('now'));";

  const signIn = async (withPasskey: boolean) => {
    if (loading || (!withPasskey && !password.trim())) return;
    if (turnstileSiteKey && !turnstileToken) {
      setError('Vui lòng bấm ô xác minh bảo mật trước khi đăng nhập.');
      return;
    }
    setLoading(true);
    setUsingPasskey(withPasskey);
    setError('');
    try {
      if (withPasskey) await api.loginWithPasskey(turnstileToken || undefined);
      else await api.login(password, turnstileToken || undefined);
      notify('Đăng nhập thành công');
      onSuccess();
    } catch (err) {
      if (widgetIdRef.current && window.turnstile) {
        window.turnstile.reset(widgetIdRef.current);
        setTurnstileToken('');
      }
      setError(
        withPasskey ? passkeyError(err) : err instanceof Error
          ? err.message
          : 'Mật khẩu chưa đúng hoặc kết nối mạng bị gián đoạn.',
      );
    } finally {
      setLoading(false);
      setUsingPasskey(false);
    }
  };

  return (
    <main className="login-screen">
      <div className="login-shell">
        <section className="login-brand-pane" aria-label="Giới thiệu tính năng">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 11, marginBottom: 18 }}>
              <span className="brand-mark" aria-hidden="true">
                <ShieldCheck size={19} strokeWidth={2.1} />
              </span>
              <div>
                <h1 style={{ margin: 0, fontSize: '18px', fontWeight: 700, color: '#ffffff' }}>
                  {appTitle}
                </h1>
                <div className="brand-sub">Quản lý biến động số dư &amp; báo đơn cá nhân</div>
              </div>
            </div>

            <p style={{ margin: '0 0 18px', fontSize: '13.5px', color: '#cbd5e1', lineHeight: 1.6 }}>
              Tự động ghi sổ mọi khoản tiền vào, tiền ra từ điện thoại hoặc Email ngân hàng — riêng tư, miễn phí và không qua trung gian.
            </p>

            <div className="login-feature-list">
              <div className="login-feature-item">
                <span className="login-feature-icon" aria-hidden="true">
                  <Smartphone size={15} />
                </span>
                <div>
                  <strong>Nhận thông báo từ iPhone, Android &amp; Gmail</strong>
                  <span>Tự bóc tách số tiền, số dư cuối, mã giao dịch và nội dung chuyển khoản.</span>
                </div>
              </div>
              <div className="login-feature-item">
                <span className="login-feature-icon" aria-hidden="true">
                  <QrCode size={15} />
                </span>
                <div>
                  <strong>Tạo mã VietQR kèm mã đơn hàng</strong>
                  <span>Sao chép hoặc chia sẻ ảnh QR ngay cho khách qua Zalo, Messenger, Telegram.</span>
                </div>
              </div>
              <div className="login-feature-item">
                <span className="login-feature-icon" aria-hidden="true">
                  <Bell size={15} />
                </span>
                <div>
                  <strong>Báo tin Telegram &amp; tự xác nhận đơn hàng</strong>
                  <span>Gửi thông báo ngay sang Web bán hàng WordPress, Google Sheets hoặc nhóm chat.</span>
                </div>
              </div>
            </div>
          </div>

          <div className="login-badge-strip" aria-label="Ưu điểm nổi bật">
            <span className="rail-pill">Tự lưu trữ trên Cloudflare</span>
            <span className="rail-pill">40+ Ngân hàng VN</span>
            <span className="rail-pill">Lưu trữ an toàn</span>
          </div>
        </section>

        <section className="login-form-pane">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <h2>Đăng nhập quản lý</h2>
            <ThemePicker />
          </div>
          <p>Đăng nhập để mở sổ giao dịch và quản lý cài đặt.</p>

          {generatedPassword && (
            <div className="notice notice-warning" style={{ flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, width: '100%' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700 }}>
                  <AlertTriangle size={16} style={{ flexShrink: 0 }} aria-hidden="true" />
                  <span>Mật khẩu quản lý lần đầu (chỉ hiển thị 1 lần duy nhất)</span>
                </div>
                {onDismissGeneratedPassword && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      claimBootstrapOnce();
                      onDismissGeneratedPassword();
                    }}
                  >
                    Đã lưu, ẩn đi
                  </button>
                )}
              </div>
              <span style={{ fontSize: '12.5px', lineHeight: 1.45 }}>
                Hệ thống vừa tạo mật khẩu lần đầu và tự điền bên dưới để bạn vào ngay. Hãy bấm Chép để lưu lại — khi tải lại trang, mật khẩu này sẽ tự ẩn vĩnh viễn để bảo mật.
              </span>
              <div className="copy-row" style={{ width: '100%' }}>
                <div className="input-with-action" style={{ flex: 1 }}>
                  <input
                    readOnly
                    type={showBootstrapPassword ? 'text' : 'password'}
                    className="input mono"
                    style={{ paddingRight: 38 }}
                    value={generatedPassword}
                    aria-label="Mật khẩu quản trị được tạo sẵn"
                  />
                  <button
                    type="button"
                    className="input-trailing-btn"
                    onClick={() => setShowBootstrapPassword((v) => !v)}
                    aria-label={showBootstrapPassword ? 'Ẩn mật khẩu tạo sẵn' : 'Hiện mật khẩu tạo sẵn'}
                    title={showBootstrapPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                  >
                    {showBootstrapPassword ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                  </button>
                </div>
                <span onClickCapture={claimBootstrapOnce} style={{ display: 'inline-flex' }}>
                  <CopyButton value={generatedPassword} label="mật khẩu quản trị" text="Chép" size="sm" />
                </span>
              </div>
            </div>
          )}

          {!passwordConfigured && !generatedPassword && (
            <div className="notice notice-warning" style={{ flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700 }}>
                <AlertTriangle size={16} style={{ flexShrink: 0 }} aria-hidden="true" />
                <span>Chưa tạo mật khẩu đăng nhập lần đầu</span>
              </div>
              <span style={{ fontSize: '12.5px', lineHeight: 1.45 }}>
                Nhờ người cài đặt chạy lệnh dưới đây một lần để đặt mật khẩu quản lý:
              </span>
              <div className="copy-row" style={{ width: '100%' }}>
                <input readOnly className="input mono" value={secretCmd} aria-label="Lệnh cấu hình mật khẩu" />
                <CopyButton value={secretCmd} label="lệnh đặt mật khẩu" text="Chép" size="sm" />
              </div>
            </div>
          )}

          {canUseGoogle && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginBottom: 14 }}>
              <div
                ref={googleBtnRef}
                style={{
                  display: 'flex',
                  justifyContent: 'center',
                  minHeight: 42,
                  alignItems: 'center',
                }}
              >
                {!googleReady && (
                  <span style={{ fontSize: '12.5px', color: 'var(--ink-muted)' }}>
                    Đang tải nút đăng nhập Google...
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }} aria-hidden="true">
                <div style={{ flex: 1, height: 1, background: 'var(--border-subtle)' }} />
                <span style={{ fontSize: '12px', color: 'var(--ink-muted)', fontWeight: 500, whiteSpace: 'nowrap' }}>
                  hoặc dùng mật khẩu quản trị
                </span>
                <div style={{ flex: 1, height: 1, background: 'var(--border-subtle)' }} />
              </div>
            </div>
          )}

          <form
            onSubmit={(event) => { event.preventDefault(); void signIn(false); }}
            autoComplete="on"
            style={{ display: 'flex', flexDirection: 'column', gap: 15 }}
          >
            <input
              type="text"
              name="username"
              autoComplete="username"
              defaultValue="admin"
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
              readOnly
            />

            <div className="field">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <label htmlFor="admin-password-input" className="field-label" style={{ marginBottom: 0 }}>
                  Mật khẩu quản trị
                </label>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  style={{ height: 24, padding: '0 6px', fontSize: '12px' }}
                  aria-expanded={showForgotHelp}
                  aria-controls="forgot-password-guide"
                  onClick={() => setShowForgotHelp((v) => !v)}
                >
                  {showForgotHelp ? 'Ẩn hướng dẫn' : 'Quên mật khẩu?'}
                </button>
              </div>
              <div className="input-with-action">
                <Lock size={15} className="input-leading-icon" aria-hidden="true" />
                <input
                  id="admin-password-input"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  className="input"
                  style={{ paddingLeft: 34, paddingRight: 38 }}
                  placeholder="Nhập mật khẩu của bạn..."
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoFocus
                  required
                />
                <button
                  type="button"
                  className="input-trailing-btn"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                  title={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                >
                  {showPassword ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                </button>
              </div>
            </div>

            {turnstileSiteKey && (
              <div style={{ display: 'flex', justifyContent: 'center' }}>
                <div ref={widgetContainerRef} />
              </div>
            )}

            {error && (
              <div role="alert" className="notice notice-danger" style={{ marginBottom: 0, padding: '10px 12px' }}>
                <span style={{ fontSize: '13px', fontWeight: 500 }}>{error}</span>
              </div>
            )}

            <button
              type="submit"
              className="btn btn-primary"
              style={{ width: '100%', height: 42 }}
              disabled={loading || !passwordConfigured}
            >
              <span>{loading && !usingPasskey ? 'Đang đăng nhập...' : 'Vào trang quản lý'}</span>
              <ArrowRight size={15} aria-hidden="true" />
            </button>
            {supportsPasskeys() && (
              <button
                type="button"
                className="btn"
                style={{ width: '100%', height: 42 }}
                disabled={loading}
                onClick={() => void signIn(true)}
              >
                <Fingerprint size={17} aria-hidden="true" />
                {usingPasskey ? 'Đang xác minh passkey…' : 'Đăng nhập bằng passkey'}
              </button>
            )}
          </form>

          {showForgotHelp && (
            <div
              id="forgot-password-guide"
              className="flat-well"
              style={{
                marginTop: 14,
                padding: '12px 14px',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                fontSize: '12.5px',
                lineHeight: 1.5,
              }}
            >
              <strong style={{ fontSize: '13px' }}>
                Cách lấy lại / đổi mật khẩu quản trị khi quên mật khẩu cũ
              </strong>

              <div>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                  1. Qua Terminal (nhanh nhất — ghi đè mật khẩu cũ ngay lập tức):
                </div>
                <div className="copy-row" style={{ width: '100%' }}>
                  <input
                    readOnly
                    className="input mono"
                    value={resetSecretCmd}
                    aria-label="Lệnh đặt lại ADMIN_PASSWORD"
                  />
                  <CopyButton value={resetSecretCmd} label="lệnh đặt lại mật khẩu" text="Chép" size="sm" />
                </div>
              </div>

              <div>
                <strong>2. Trên web Cloudflare Dashboard (không cần máy tính):</strong> Vào{' '}
                <strong>Workers &amp; Pages → pay-personal → Settings → Variables and Secrets → Add Secret</strong>{' '}
                tên <code className="mono">ADMIN_PASSWORD</code>, nhập mật khẩu mới rồi bấm <strong>Deploy</strong>.
              </div>

              <div>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                  3. Qua D1 Console (nếu muốn tiếp tục đổi mật khẩu ngay trên giao diện Web):
                </div>
                <div style={{ marginBottom: 6, color: 'var(--ink-muted)' }}>
                  Vào <strong>Storage &amp; Databases → D1 → pay-personal-db → Console</strong>, chạy lệnh SQL dưới đây để đặt mật khẩu tạm{' '}
                  <code className="mono">MatKhauTam_2026!</code>, sau đó đăng nhập và đổi lại trong Cài đặt:
                </div>
                <div className="copy-row" style={{ width: '100%' }}>
                  <input
                    readOnly
                    className="input mono"
                    value={resetD1Sql}
                    aria-label="Lệnh SQL đặt lại mật khẩu tạm trong D1"
                  />
                  <CopyButton value={resetD1Sql} label="câu lệnh SQL đặt lại mật khẩu" text="Chép" size="sm" />
                </div>
              </div>

              <div style={{ color: 'var(--ink-muted)' }}>
                <strong>4. Đang chạy máy Local (</strong>
                <code className="mono">pnpm dev</code>
                <strong>):</strong> Mở file <code className="mono">.dev.vars</code> trong thư mục dự án để xem hoặc sửa dòng{' '}
                <code className="mono">ADMIN_PASSWORD=...</code>.
              </div>
            </div>
          )}

          <div
            style={{
              marginTop: 18,
              paddingTop: 12,
              borderTop: '1px solid var(--border-subtle)',
              textAlign: 'center',
              fontSize: '12px',
              color: 'var(--ink-muted)',
              display: 'flex',
              justifyContent: 'center',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <a href="/chinh-sach-bao-mat" style={{ color: 'var(--accent)', fontWeight: 500 }}>
              Chính sách bảo vệ dữ liệu cá nhân
            </a>
            <span aria-hidden="true">·</span>
            <span>Mã nguồn mở tự chạy độc lập</span>
          </div>
        </section>
      </div>
    </main>
  );
}
