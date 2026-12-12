import React from 'react';
import type { KnownAccountOption } from '../../shared/types';

export function KnownAccountOptions({ accounts }: { accounts: KnownAccountOption[] }) {
  return <>{[true, false].map(saved => {
    const group = accounts.filter(a => a.is_saved === saved);
    return group.length > 0 && (
      <optgroup key={String(saved)} label={saved ? 'Đã lưu' : 'Từ lịch sử giao dịch'}>
        {group.map(a => (
          <option key={a.id} value={a.id}>
            {a.bank_name} · {a.account_number}
            {a.aliases?.length ? ` · ${a.aliases.join(', ')}` : ''}
            {a.account_holder ? ` · ${a.account_holder}` : ''}
            {a.is_default ? ' (mặc định)' : ''}
          </option>
        ))}
      </optgroup>
    );
  })}</>;
}
