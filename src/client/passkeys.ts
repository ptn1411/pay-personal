import { browserSupportsWebAuthn, WebAuthnError } from '@simplewebauthn/browser';

export function supportsPasskeys() {
  return window.isSecureContext && browserSupportsWebAuthn() &&
    (location.protocol === 'https:' || location.hostname === 'localhost');
}

export function passkeyError(error: unknown): string {
  if (error instanceof Error) {
    switch (error.name) {
      case 'AbortError':
      case 'NotAllowedError':
        return 'Bạn đã huỷ, hết thời gian hoặc thiết bị không có passkey phù hợp.';
      case 'InvalidStateError':
        return 'Thiết bị đã lưu passkey cho tài khoản này.';
      case 'SecurityError':
        return 'Không thể dùng passkey trên tên miền này.';
    }
    if (!(error instanceof WebAuthnError || error instanceof DOMException)) return error.message;
  }
  return 'Không thể dùng passkey. Hãy kiểm tra khoá màn hình hoặc thử thiết bị khác.';
}
