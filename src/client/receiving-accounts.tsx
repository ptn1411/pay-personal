import React, { useEffect, useState } from 'react';
import type { BankAccountRecord } from '../shared/types';
import { api } from './api';

export interface ReceivingAccounts {
  accounts: BankAccountRecord[] | null;
  error: boolean;
}

export function useReceivingAccounts(authenticated: boolean, needed: boolean, refresh: number) {
  const [state, setState] = useState<ReceivingAccounts & { version: number }>({ accounts: null, error: false, version: refresh });

  useEffect(() => {
    if (!authenticated) {
      setState({ accounts: null, error: false, version: refresh });
      return;
    }
    if (!needed) return;
    let active = true;
    api.listBankAccounts().then(({ data }) => {
      if (active) setState({ accounts: data, error: false, version: refresh });
    }).catch(() => {
      if (active) setState({ accounts: null, error: true, version: refresh });
    });
    return () => { active = false; };
  }, [authenticated, needed, refresh]);

  return state.version === refresh ? state : { accounts: null, error: false };
}

export function AccountLoadNotice({ error }: { error: boolean }) {
  return error ? (
    <p role="alert">Không tải được tài khoản nhận tiền. Hãy bấm Làm mới.</p>
  ) : (
    <div className="skeleton load-placeholder" role="status" aria-label="Đang tải tài khoản nhận tiền" />
  );
}
