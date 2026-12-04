import { assertNoForbiddenBankSecrets, simulateDebtPayoffStrategy } from '../shared/finance-engine';
import {
  FINANCE_PLAN_LIMITS,
  type FinancePeriod,
  type FinancePlanTier,
  type FinanceUserProfile,
} from '../shared/finance-types';
import {
  checkLoginRateLimit,
  clearLoginFailures,
  getSettings,
  recordLoginFailure,
  resolveRuntimeSecrets,
} from './db';
import type { Env } from './env';
import { answerFinanceQuestion } from './finance-assistant';
import { signFinanceSession, verifyFinanceSession, verifyPasswordPbkdf2 } from './finance-crypto';
import {
  adjustAccountBalance,
  assertPlanAllows,
  contributeToGoal,
  createAsset,
  createBill,
  createCategory,
  createDebt,
  createFamilyGroup,
  createFinanceTransaction,
  createFinanceUser,
  createFinancialAccount,
  createGoal,
  createRecurringTransaction,
  createRule,
  deleteAsset,
  deleteBill,
  deleteBudget,
  deleteCategory,
  deleteDebt,
  deleteFinanceTransaction,
  deleteFinancialAccount,
  deleteGoal,
  deleteRecurringTransaction,
  deleteRule,
  ensureFinanceSchema,
  ensureOwnerFinanceProfile,
  exportUserPrivacyBackup,
  FinanceServiceError,
  getCashFlowReportForUser,
  getFinanceDashboard,
  getFinanceUserById,
  hasPendingFamilyInviteForEmail,
  importCsvTransactions,
  inviteOrJoinFamilyGroup,
  listAssets,
  listBills,
  listBudgets,
  listCategories,
  listDebts,
  listFamilyGroupsForUser,
  listFinanceTransactions,
  listFinancialAccounts,
  listGoals,
  listNotifications,
  listRecurringTransactions,
  listRules,
  markBillPaid,
  markNotificationRead,
  permanentlyDeleteFinanceUser,
  recordDebtPayment,
  recordFinanceAudit,
  restoreUserPrivacyBackup,
  updateAssetValuation,
  updateFinanceTransaction,
  updateFinanceUserProfile,
  updateFinancialAccount,
  upsertBudget,
} from './finance-db';

const FINANCE_SESSION_COOKIE = 'pf_session';
const MAX_FINANCE_BODY_BYTES = 512 * 1024;

export interface FinanceAdminAuthFallback {
  authenticated: boolean;
  accessEmail: string | null;
}

function readFinanceCookie(request: Request, name: string): string | null {
  const raw = request.headers.get('cookie');
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0 && part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function isSameOrigin(request: Request, expectedOrigin: string): boolean {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const origin = request.headers.get('origin');
  if (origin && origin !== expectedOrigin) return false;
  const fetchSite = request.headers.get('sec-fetch-site')?.toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  return true;
}

function makeCookieHeader(request: Request, value: string, maxAgeSec: number): string {
  const isHttps = new URL(request.url).protocol === 'https:';
  return `${FINANCE_SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${isHttps ? '; Secure' : ''}`;
}

function sanitizeCsvCell(val: unknown): string {
  const s = String(val ?? '').replace(/[\r\n]+/g, ' ');
  const neutralized = /^[=+\-@\t\u0000-\u001f]/.test(s) || /^\s+[=+\-@]/.test(s) ? `'${s}` : s;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

async function readJsonObj(request: Request): Promise<Record<string, unknown>> {
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_FINANCE_BODY_BYTES) {
    throw new FinanceServiceError(413, 'Kích thước dữ liệu gửi lên vượt quá giới hạn 512 KB');
  }
  const text = new TextDecoder().decode(buf).trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new FinanceServiceError(400, 'Dữ liệu JSON phải là một object hợp lệ');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof FinanceServiceError) throw err;
    throw new FinanceServiceError(400, 'Nội dung JSON không hợp lệ');
  }
}

export async function resolveFinanceUser(
  request: Request,
  env: Env,
  adminFallback: FinanceAdminAuthFallback,
): Promise<{ user: FinanceUserProfile | null; authSource: 'pf_bearer' | 'pf_cookie' | 'owner_sso' | 'none' }> {
  await ensureFinanceSchema(env.DB);
  const url = new URL(request.url);
  const secrets = await resolveRuntimeSecrets(env.DB, env);

  // 1. Check dedicated Pay Finance Bearer token
  const authHeader = request.headers.get('authorization') || '';
  if (/^Bearer\s+pfu\./i.test(authHeader)) {
    const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
    const verified = await verifyFinanceSession(bearer, secrets.sessionSecret);
    if (verified.ok && verified.userId) {
      const user = await getFinanceUserById(env.DB, verified.userId);
      if (user) return { user, authSource: 'pf_bearer' };
    }
  }

  // 2. Check dedicated Pay Finance HttpOnly cookie (same-origin CSRF checked on mutations)
  const pfCookie = readFinanceCookie(request, FINANCE_SESSION_COOKIE);
  if (pfCookie) {
    const verified = await verifyFinanceSession(pfCookie, secrets.sessionSecret);
    if (verified.ok && verified.userId) {
      if (!isSameOrigin(request, url.origin)) {
        return { user: null, authSource: 'none' };
      }
      const user = await getFinanceUserById(env.DB, verified.userId);
      if (user) return { user, authSource: 'pf_cookie' };
    }
  }

  // 3. Fallback SSO for Pay Personal Owner
  if (adminFallback.authenticated) {
    const owner = await ensureOwnerFinanceProfile(env.DB, adminFallback.accessEmail, secrets.sessionSecret);
    return { user: owner, authSource: 'owner_sso' };
  }

  return { user: null, authSource: 'none' };
}

export async function handleFinanceApiRequest(
  request: Request,
  env: Env,
  adminFallback: FinanceAdminAuthFallback,
  jsonFn: (data: unknown, status?: number, extraHeaders?: Record<string, string>) => Response,
  securityHeaders: Record<string, string>,
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const subPath = path.replace(/^\/api\/v1\/finance/, '') || '/';
  const clientIp = request.headers.get('cf-connecting-ip')?.trim() || 'local';

  try {
    await ensureFinanceSchema(env.DB);
    const secrets = await resolveRuntimeSecrets(env.DB, env);
    const cryptoSecret = secrets.sessionSecret;

    // ─── Public Authentication Routes for Pay Finance Multi-User ──────────
    if (method === 'POST' && subPath === '/auth/register') {
      const rateKey = `pf_reg:${clientIp}`;
      const rate = await checkLoginRateLimit(env.DB, rateKey);
      if (!rate.allowed) {
        return jsonFn({ error: `Quá nhiều yêu cầu đăng ký. Thử lại sau ${rate.retryAfterSec}s.` }, 429, {
          'Retry-After': String(rate.retryAfterSec),
        });
      }
      const body = await readJsonObj(request);
      assertNoForbiddenBankSecrets(body);
      const email = String(body.email || '').trim().toLowerCase();
      const publicSignupEnabled = env.ALLOW_PUBLIC_FINANCE_SIGNUP?.trim().toLowerCase() === 'true';
      const hasInvite = email ? await hasPendingFamilyInviteForEmail(env.DB, email) : false;
      if (!adminFallback.authenticated && !publicSignupEnabled && !hasInvite) {
        await recordLoginFailure(env.DB, rateKey);
        return jsonFn(
          { error: 'Đăng ký Pay Finance mới đang giới hạn cho quản trị viên hoặc email được mời vào nhóm gia đình.' },
          403,
        );
      }
      const requestedTier =
        adminFallback.authenticated && typeof body.plan_tier === 'string'
          ? (body.plan_tier as FinancePlanTier)
          : 'free';
      try {
        const user = await createFinanceUser(env.DB, {
          email,
          password: String(body.password || ''),
          display_name: typeof body.display_name === 'string' ? body.display_name : undefined,
          plan_tier: requestedTier,
          locale: body.locale === 'en' ? 'en' : 'vi',
        });
        await clearLoginFailures(env.DB, rateKey);
        const token = await signFinanceSession(user.id, cryptoSecret);
        await recordFinanceAudit(env.DB, {
          userId: user.id,
          action: 'auth.register',
          entityType: 'users',
          entityId: user.id,
          clientIp,
        });
        return jsonFn({ data: { user, token } }, 201, {
          'Set-Cookie': makeCookieHeader(request, token, 7 * 24 * 3600),
        });
      } catch (err) {
        await recordLoginFailure(env.DB, rateKey);
        throw err;
      }
    }

    if (method === 'POST' && subPath === '/auth/login') {
      const rateKey = `pf_log:${clientIp}`;
      const rate = await checkLoginRateLimit(env.DB, rateKey);
      if (!rate.allowed) {
        return jsonFn(
          { error: `Quá nhiều lần đăng nhập sai. Vui lòng thử lại sau ${rate.retryAfterSec} giây.` },
          429,
          { 'Retry-After': String(rate.retryAfterSec) },
        );
      }
      const body = await readJsonObj(request);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const row = await env.DB
        .prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?) AND deleted_at IS NULL LIMIT 1')
        .bind(email)
        .first<Record<string, unknown>>();
      const valid = row
        ? await verifyPasswordPbkdf2(
            password,
            row.password_hash ? String(row.password_hash) : null,
            row.password_salt ? String(row.password_salt) : null,
          )
        : false;
      if (!valid || !row) {
        await recordLoginFailure(env.DB, rateKey);
        return jsonFn({ error: 'Email hoặc mật khẩu không chính xác' }, 401);
      }
      await clearLoginFailures(env.DB, rateKey);
      const user = await getFinanceUserById(env.DB, String(row.id));
      if (!user) return jsonFn({ error: 'Tài khoản không khả dụng' }, 401);
      const token = await signFinanceSession(user.id, cryptoSecret);
      await recordFinanceAudit(env.DB, { userId: user.id, action: 'auth.login', entityType: 'users', entityId: user.id, clientIp });
      return jsonFn({ data: { user, token } }, 200, {
        'Set-Cookie': makeCookieHeader(request, token, 7 * 24 * 3600),
      });
    }

    if (method === 'POST' && subPath === '/auth/logout') {
      if (!isSameOrigin(request, url.origin)) {
        return jsonFn({ error: 'Yêu cầu đăng xuất chéo nguồn bị từ chối' }, 403);
      }
      return jsonFn({ ok: true }, 200, {
        'Set-Cookie': makeCookieHeader(request, '', 0),
      });
    }

    // ─── Authenticated Pay Finance Routes ─────────────────────────────────
    const resolved = await resolveFinanceUser(request, env, adminFallback);
    if (!resolved.user) {
      return jsonFn({ error: 'Vui lòng đăng nhập để truy cập Pay Finance' }, 401);
    }
    const user = resolved.user;

    if (method === 'GET' && subPath === '/auth/me') {
      return jsonFn({ data: { user, auth_source: resolved.authSource, plan_limits: FINANCE_PLAN_LIMITS } });
    }

    if (method === 'GET' && subPath === '/profile') {
      return jsonFn({ data: { user, plan_limits: FINANCE_PLAN_LIMITS } });
    }

    if ((method === 'PATCH' || method === 'PUT') && subPath === '/profile') {
      const body = await readJsonObj(request);
      assertNoForbiddenBankSecrets(body);
      if (typeof body.plan_tier === 'string' && !adminFallback.authenticated) {
        return jsonFn({ error: 'Không thể tự thay đổi gói dịch vụ qua hồ sơ cá nhân' }, 403);
      }
      const updated = await updateFinanceUserProfile(env.DB, user.id, {
        display_name: typeof body.display_name === 'string' ? body.display_name : undefined,
        locale: body.locale === 'en' || body.locale === 'vi' ? body.locale : undefined,
        currency: typeof body.currency === 'string' ? body.currency : undefined,
        plan_tier:
          adminFallback.authenticated && typeof body.plan_tier === 'string'
            ? (body.plan_tier as FinancePlanTier)
            : undefined,
        notification_prefs:
          body.notification_prefs && typeof body.notification_prefs === 'object'
            ? (body.notification_prefs as Record<string, unknown>)
            : undefined,
      });
      await recordFinanceAudit(env.DB, { userId: user.id, action: 'profile.update', entityType: 'users', entityId: user.id, clientIp });
      return jsonFn({ data: { user: updated, plan_limits: FINANCE_PLAN_LIMITS } });
    }

    // Dashboard
    if (method === 'GET' && subPath === '/dashboard') {
      const p = (url.searchParams.get('period') || 'month') as FinancePeriod;
      const period: FinancePeriod = p === 'day' || p === 'week' || p === 'quarter' || p === 'year' ? p : 'month';
      const summary = await getFinanceDashboard(env.DB, user, period);
      return jsonFn({ data: summary });
    }

    // Financial Accounts
    if (method === 'GET' && subPath === '/accounts') {
      return jsonFn({ data: await listFinancialAccounts(env.DB, user.id) });
    }

    if (method === 'POST' && subPath === '/accounts') {
      const body = await readJsonObj(request);
      assertNoForbiddenBankSecrets(body);
      const created = await createFinancialAccount(
        env.DB,
        user,
        {
          name: String(body.name || ''),
          provider_name: typeof body.provider_name === 'string' ? body.provider_name : undefined,
          provider_code: typeof body.provider_code === 'string' ? body.provider_code : null,
          account_type: (typeof body.account_type === 'string' ? body.account_type : 'bank') as never,
          currency: typeof body.currency === 'string' ? body.currency : user.currency,
          initial_balance: Number(body.initial_balance || 0),
          account_number: typeof body.account_number === 'string' ? body.account_number : undefined,
          connection_source: typeof body.connection_source === 'string' ? body.connection_source : 'manual',
        },
        cryptoSecret,
      );
      return jsonFn({ data: created }, 201);
    }

    const accMatch = subPath.match(/^\/accounts\/([a-zA-Z0-9_-]+)$/);
    if (accMatch) {
      if (method === 'PATCH' || method === 'PUT') {
        const body = await readJsonObj(request);
        assertNoForbiddenBankSecrets(body);
        const updated = await updateFinancialAccount(env.DB, user.id, accMatch[1], {
          name: typeof body.name === 'string' ? body.name : undefined,
          provider_name: typeof body.provider_name === 'string' ? body.provider_name : undefined,
          is_archived: body.is_archived !== undefined ? Boolean(body.is_archived) : undefined,
          family_group_id: body.family_group_id !== undefined ? (body.family_group_id ? String(body.family_group_id) : null) : undefined,
        });
        return jsonFn({ data: updated });
      }
      if (method === 'DELETE') {
        await deleteFinancialAccount(env.DB, user.id, accMatch[1]);
        return jsonFn({ ok: true });
      }
    }

    const accAdjMatch = subPath.match(/^\/accounts\/([a-zA-Z0-9_-]+)\/adjust-balance$/);
    if (method === 'POST' && accAdjMatch) {
      const body = await readJsonObj(request);
      const updated = await adjustAccountBalance(
        env.DB,
        user.id,
        accAdjMatch[1],
        Number(body.balance),
        typeof body.note === 'string' ? body.note : undefined,
      );
      return jsonFn({ data: updated });
    }

    // Categories & Smart Rules
    if (method === 'GET' && subPath === '/categories') {
      return jsonFn({ data: await listCategories(env.DB, user.id) });
    }
    if (method === 'POST' && subPath === '/categories') {
      const body = await readJsonObj(request);
      const created = await createCategory(env.DB, user.id, {
        name: String(body.name || ''),
        name_en: typeof body.name_en === 'string' ? body.name_en : undefined,
        kind: body.kind === 'income' ? 'income' : 'expense',
        parent_id: body.parent_id ? String(body.parent_id) : null,
        icon: typeof body.icon === 'string' ? body.icon : undefined,
        color: typeof body.color === 'string' ? body.color : undefined,
      });
      return jsonFn({ data: created }, 201);
    }
    const catMatch = subPath.match(/^\/categories\/([a-zA-Z0-9_-]+)$/);
    if (method === 'DELETE' && catMatch) {
      await deleteCategory(env.DB, user.id, catMatch[1]);
      return jsonFn({ ok: true });
    }

    if (method === 'GET' && subPath === '/rules') {
      return jsonFn({ data: await listRules(env.DB, user.id) });
    }
    if (method === 'POST' && subPath === '/rules') {
      const body = await readJsonObj(request);
      const created = await createRule(env.DB, user.id, {
        name: String(body.name || ''),
        pattern: String(body.pattern || ''),
        category_id: String(body.category_id || ''),
        match_field: (body.match_field as 'description' | 'counterparty' | 'any') || 'any',
        tx_type: typeof body.tx_type === 'string' ? (body.tx_type as never) : null,
        priority: Number(body.priority || 10),
      });
      return jsonFn({ data: created }, 201);
    }
    const ruleMatch = subPath.match(/^\/rules\/([a-zA-Z0-9_-]+)$/);
    if (method === 'DELETE' && ruleMatch) {
      await deleteRule(env.DB, user.id, ruleMatch[1]);
      return jsonFn({ ok: true });
    }

    // Transactions
    if (method === 'GET' && subPath === '/transactions') {
      const res = await listFinanceTransactions(env.DB, user.id, {
        search: url.searchParams.get('search') || undefined,
        account_id: url.searchParams.get('account_id') || undefined,
        tx_type: (url.searchParams.get('tx_type') as never) || undefined,
        category_id: url.searchParams.get('category_id') || undefined,
        date_from: url.searchParams.get('date_from') || undefined,
        date_to: url.searchParams.get('date_to') || undefined,
        limit: Number(url.searchParams.get('limit') || 100),
        offset: Number(url.searchParams.get('offset') || 0),
      });
      return jsonFn(res);
    }

    if (method === 'POST' && subPath === '/transactions') {
      const body = await readJsonObj(request);
      assertNoForbiddenBankSecrets(body);
      const outcome = await createFinanceTransaction(env.DB, env, user.id, {
        account_id: String(body.account_id || ''),
        to_account_id: body.to_account_id ? String(body.to_account_id) : null,
        amount: Number(body.amount || 0),
        tx_type: (typeof body.tx_type === 'string' ? body.tx_type : 'expense') as never,
        category_id: body.category_id ? String(body.category_id) : null,
        description: typeof body.description === 'string' ? body.description : '',
        counterparty: typeof body.counterparty === 'string' ? body.counterparty : null,
        transacted_at: typeof body.transacted_at === 'string' ? body.transacted_at : undefined,
        source: (typeof body.source === 'string' ? body.source : 'manual') as never,
        bank_ref_id: typeof body.bank_ref_id === 'string' ? body.bank_ref_id : null,
        notes: typeof body.notes === 'string' ? body.notes : null,
        family_group_id: body.family_group_id ? String(body.family_group_id) : null,
        attachment:
          body.attachment && typeof body.attachment === 'object'
            ? (body.attachment as { file_name: string; mime_type: string; data_url: string })
            : null,
      });
      return jsonFn({ data: outcome }, outcome.duplicate ? 200 : 201);
    }

    if (method === 'POST' && subPath === '/transactions/import-csv') {
      assertPlanAllows(user.plan_tier, 'csvImport');
      const body = await readJsonObj(request);
      const result = await importCsvTransactions(env.DB, env, user, {
        account_id: String(body.account_id || ''),
        csv_text: String(body.csv_text || ''),
        file_name: typeof body.file_name === 'string' ? body.file_name : undefined,
      });
      return jsonFn({ data: result });
    }

    if (method === 'GET' && subPath === '/transactions/export.csv') {
      assertPlanAllows(user.plan_tier, 'csvExport');
      const [{ data: txs }, accounts, categories] = await Promise.all([
        listFinanceTransactions(env.DB, user.id, {
          account_id: url.searchParams.get('account_id') || undefined,
          tx_type: (url.searchParams.get('tx_type') as never) || undefined,
          category_id: url.searchParams.get('category_id') || undefined,
          date_from: url.searchParams.get('date_from') || undefined,
          date_to: url.searchParams.get('date_to') || undefined,
          limit: 500,
        }),
        listFinancialAccounts(env.DB, user.id),
        listCategories(env.DB, user.id),
      ]);
      const accNames = new Map(accounts.map((a) => [a.id, a.name]));
      const catNames = new Map(categories.map((c) => [c.id, c.name]));
      const header = ['Thời gian', 'Tài khoản', 'Loại', 'Số tiền (VND)', 'Danh mục', 'Đối tượng', 'Nội dung', 'Nguồn', 'Mã tham chiếu', 'Ghi chú'];
      const lines = [
        header.map(sanitizeCsvCell).join(','),
        ...txs.map((t) =>
          [
            t.transacted_at,
            accNames.get(t.account_id) || t.account_id,
            t.tx_type,
            t.amount,
            t.category_id ? catNames.get(t.category_id) || '' : t.tx_type === 'transfer' ? 'Chuyển nội bộ' : '',
            t.counterparty || '',
            t.description,
            t.source,
            t.bank_ref_id || '',
            t.notes || '',
          ]
            .map(sanitizeCsvCell)
            .join(','),
        ),
      ];
      return new Response(`\uFEFF${lines.join('\r\n')}`, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="pay-finance-transactions.csv"',
          'Cache-Control': 'no-store',
          ...securityHeaders,
        },
      });
    }

    const txMatch = subPath.match(/^\/transactions\/([a-zA-Z0-9_-]+)$/);
    if (txMatch) {
      if (method === 'PUT' || method === 'PATCH') {
        const body = await readJsonObj(request);
        const updated = await updateFinanceTransaction(env.DB, user.id, txMatch[1], {
          amount: body.amount !== undefined ? Number(body.amount) : undefined,
          category_id: body.category_id !== undefined ? (body.category_id ? String(body.category_id) : null) : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          counterparty: body.counterparty !== undefined ? (body.counterparty ? String(body.counterparty) : null) : undefined,
          notes: body.notes !== undefined ? (body.notes ? String(body.notes) : null) : undefined,
          verification_status: typeof body.verification_status === 'string' ? (body.verification_status as never) : undefined,
        });
        return jsonFn({ data: updated });
      }
      if (method === 'DELETE') {
        await deleteFinanceTransaction(env.DB, user.id, txMatch[1]);
        return jsonFn({ ok: true });
      }
    }

    // Recurring Transactions
    if (method === 'GET' && subPath === '/recurring') {
      return jsonFn({ data: await listRecurringTransactions(env.DB, user.id) });
    }
    if (method === 'POST' && subPath === '/recurring') {
      const body = await readJsonObj(request);
      const created = await createRecurringTransaction(env.DB, user, {
        title: String(body.title || ''),
        account_id: String(body.account_id || ''),
        to_account_id: body.to_account_id ? String(body.to_account_id) : null,
        category_id: body.category_id ? String(body.category_id) : null,
        amount: Number(body.amount || 0),
        tx_type: (typeof body.tx_type === 'string' ? body.tx_type : 'expense') as never,
        frequency: (typeof body.frequency === 'string' ? body.frequency : 'monthly') as never,
        next_run_date: String(body.next_run_date || new Date().toISOString().slice(0, 10)),
        notes: typeof body.notes === 'string' ? body.notes : null,
      });
      return jsonFn({ data: created }, 201);
    }
    const recMatch = subPath.match(/^\/recurring\/([a-zA-Z0-9_-]+)$/);
    if (method === 'DELETE' && recMatch) {
      await deleteRecurringTransaction(env.DB, user.id, recMatch[1]);
      return jsonFn({ ok: true });
    }

    // Budgets
    if (method === 'GET' && subPath === '/budgets') {
      const month = url.searchParams.get('month') || undefined;
      return jsonFn({ data: await listBudgets(env.DB, user.id, month) });
    }
    if (method === 'POST' && subPath === '/budgets') {
      const body = await readJsonObj(request);
      const created = await upsertBudget(env.DB, user, {
        month: String(body.month || ''),
        name: String(body.name || ''),
        total_limit: body.total_limit !== undefined ? Number(body.total_limit) : undefined,
        rollover_enabled: Boolean(body.rollover_enabled),
        family_group_id: body.family_group_id ? String(body.family_group_id) : null,
        categories: Array.isArray(body.categories)
          ? (body.categories as Array<{ category_id: string; limit_amount: number }>)
          : [],
      });
      return jsonFn({ data: created }, 201);
    }
    const bdgMatch = subPath.match(/^\/budgets\/([a-zA-Z0-9_-]+)$/);
    if (method === 'DELETE' && bdgMatch) {
      await deleteBudget(env.DB, user.id, bdgMatch[1]);
      return jsonFn({ ok: true });
    }

    // Cash Flow Reports
    if (method === 'GET' && subPath === '/reports/cashflow') {
      const p = (url.searchParams.get('period') || 'month') as FinancePeriod;
      const period: FinancePeriod = p === 'day' || p === 'week' || p === 'quarter' || p === 'year' ? p : 'month';
      const accFilter = url.searchParams.get('account_id') || null;
      return jsonFn({ data: await getCashFlowReportForUser(env.DB, user.id, period, accFilter) });
    }

    // Bills
    if (method === 'GET' && subPath === '/bills') {
      return jsonFn({ data: await listBills(env.DB, user.id) });
    }
    if (method === 'POST' && subPath === '/bills') {
      assertPlanAllows(user.plan_tier, 'bills');
      const body = await readJsonObj(request);
      const created = await createBill(env.DB, user, {
        name: String(body.name || ''),
        bill_kind: typeof body.bill_kind === 'string' ? (body.bill_kind as never) : 'other',
        expected_amount: Number(body.expected_amount || 0),
        due_date: String(body.due_date || ''),
        billing_cycle: typeof body.billing_cycle === 'string' ? (body.billing_cycle as never) : 'monthly',
        account_id: body.account_id ? String(body.account_id) : null,
        category_id: body.category_id ? String(body.category_id) : null,
        remind_days_before: body.remind_days_before !== undefined ? Number(body.remind_days_before) : 3,
        family_group_id: body.family_group_id ? String(body.family_group_id) : null,
        notes: typeof body.notes === 'string' ? body.notes : null,
      });
      return jsonFn({ data: created }, 201);
    }
    const billPayMatch = subPath.match(/^\/bills\/([a-zA-Z0-9_-]+)\/pay$/);
    if (method === 'POST' && billPayMatch) {
      assertPlanAllows(user.plan_tier, 'bills');
      const body = await readJsonObj(request);
      const updated = await markBillPaid(env.DB, env, user.id, billPayMatch[1], {
        account_id: body.account_id ? String(body.account_id) : null,
        paid_amount: body.paid_amount !== undefined ? Number(body.paid_amount) : undefined,
        paid_at: typeof body.paid_at === 'string' ? body.paid_at : undefined,
      });
      return jsonFn({ data: updated });
    }
    const billMatch = subPath.match(/^\/bills\/([a-zA-Z0-9_-]+)$/);
    if (method === 'DELETE' && billMatch) {
      await deleteBill(env.DB, user.id, billMatch[1]);
      return jsonFn({ ok: true });
    }

    // Savings Goals
    if (method === 'GET' && subPath === '/goals') {
      return jsonFn({ data: await listGoals(env.DB, user.id) });
    }
    if (method === 'POST' && subPath === '/goals') {
      assertPlanAllows(user.plan_tier, 'goals');
      const body = await readJsonObj(request);
      const created = await createGoal(env.DB, user, {
        name: String(body.name || ''),
        goal_kind: typeof body.goal_kind === 'string' ? (body.goal_kind as never) : 'custom',
        target_amount: Number(body.target_amount || 0),
        current_amount: Number(body.current_amount || 0),
        target_date: String(body.target_date || ''),
        linked_account_id: body.linked_account_id ? String(body.linked_account_id) : null,
        family_group_id: body.family_group_id ? String(body.family_group_id) : null,
        notes: typeof body.notes === 'string' ? body.notes : null,
      });
      return jsonFn({ data: created }, 201);
    }
    const goalContribMatch = subPath.match(/^\/goals\/([a-zA-Z0-9_-]+)\/contribute$/);
    if (method === 'POST' && goalContribMatch) {
      assertPlanAllows(user.plan_tier, 'goals');
      const body = await readJsonObj(request);
      const updated = await contributeToGoal(env.DB, env, user.id, goalContribMatch[1], {
        amount: Number(body.amount || 0),
        account_id: body.account_id ? String(body.account_id) : null,
        note: typeof body.note === 'string' ? body.note : undefined,
      });
      return jsonFn({ data: updated });
    }
    const goalMatch = subPath.match(/^\/goals\/([a-zA-Z0-9_-]+)$/);
    if (method === 'DELETE' && goalMatch) {
      await deleteGoal(env.DB, user.id, goalMatch[1]);
      return jsonFn({ ok: true });
    }

    // Debts & Payoff Optimizer
    if (method === 'GET' && subPath === '/debts') {
      const extra = Math.max(0, Number(url.searchParams.get('extra_monthly') || 0));
      const debts = await listDebts(env.DB, user.id);
      const payoff = simulateDebtPayoffStrategy(debts, extra);
      return jsonFn({ data: { debts, payoff } });
    }
    if (method === 'GET' && subPath === '/debts/payoff-plan') {
      const extra = Math.max(0, Number(url.searchParams.get('extra_monthly') || 0));
      const debts = await listDebts(env.DB, user.id);
      return jsonFn({ data: simulateDebtPayoffStrategy(debts, extra) });
    }
    if (method === 'POST' && subPath === '/debts') {
      assertPlanAllows(user.plan_tier, 'debtsAssets');
      const body = await readJsonObj(request);
      const created = await createDebt(env.DB, user, {
        name: String(body.name || ''),
        debt_kind: typeof body.debt_kind === 'string' ? (body.debt_kind as never) : 'bank_loan',
        direction: body.direction === 'receivable' ? 'receivable' : 'payable',
        principal_amount: Number(body.principal_amount || 0),
        current_balance: body.current_balance !== undefined ? Number(body.current_balance) : undefined,
        interest_rate_pct: Number(body.interest_rate_pct || 0),
        minimum_monthly_payment: Number(body.minimum_monthly_payment || 0),
        due_date: body.due_date ? String(body.due_date) : null,
        counterparty: typeof body.counterparty === 'string' ? body.counterparty : null,
        notes: typeof body.notes === 'string' ? body.notes : null,
      });
      return jsonFn({ data: created }, 201);
    }
    const debtPayMatch = subPath.match(/^\/debts\/([a-zA-Z0-9_-]+)\/pay$/);
    if (method === 'POST' && debtPayMatch) {
      assertPlanAllows(user.plan_tier, 'debtsAssets');
      const body = await readJsonObj(request);
      const result = await recordDebtPayment(env.DB, env, user.id, debtPayMatch[1], {
        total_amount: Number(body.total_amount || 0),
        principal_amount: body.principal_amount !== undefined ? Number(body.principal_amount) : undefined,
        interest_amount: body.interest_amount !== undefined ? Number(body.interest_amount) : undefined,
        account_id: body.account_id ? String(body.account_id) : null,
        note: typeof body.note === 'string' ? body.note : undefined,
      });
      return jsonFn({ data: result });
    }
    const debtMatch = subPath.match(/^\/debts\/([a-zA-Z0-9_-]+)$/);
    if (method === 'DELETE' && debtMatch) {
      await deleteDebt(env.DB, user.id, debtMatch[1]);
      return jsonFn({ ok: true });
    }

    // Assets & Net Worth
    if (method === 'GET' && subPath === '/assets') {
      return jsonFn({ data: await listAssets(env.DB, user.id) });
    }
    if (method === 'POST' && subPath === '/assets') {
      assertPlanAllows(user.plan_tier, 'debtsAssets');
      const body = await readJsonObj(request);
      const created = await createAsset(env.DB, user, {
        name: String(body.name || ''),
        asset_kind: (typeof body.asset_kind === 'string' ? body.asset_kind : 'other') as never,
        current_value: Number(body.current_value || 0),
        purchase_value: body.purchase_value !== undefined ? Number(body.purchase_value) : undefined,
        linked_account_id: body.linked_account_id ? String(body.linked_account_id) : null,
        notes: typeof body.notes === 'string' ? body.notes : null,
      });
      return jsonFn({ data: created }, 201);
    }
    const assetMatch = subPath.match(/^\/assets\/([a-zA-Z0-9_-]+)$/);
    if (assetMatch) {
      if (method === 'PATCH' || method === 'PUT') {
        assertPlanAllows(user.plan_tier, 'debtsAssets');
        const body = await readJsonObj(request);
        const updated = await updateAssetValuation(
          env.DB,
          user.id,
          assetMatch[1],
          Number(body.current_value || 0),
          typeof body.note === 'string' ? body.note : undefined,
        );
        return jsonFn({ data: updated });
      }
      if (method === 'DELETE') {
        await deleteAsset(env.DB, user.id, assetMatch[1]);
        return jsonFn({ ok: true });
      }
    }

    // Family Finance
    if (method === 'GET' && subPath === '/family') {
      return jsonFn({ data: await listFamilyGroupsForUser(env.DB, user.id) });
    }
    if (method === 'POST' && subPath === '/family/groups') {
      const body = await readJsonObj(request);
      const created = await createFamilyGroup(env.DB, user, {
        name: String(body.name || ''),
        shared_fund_balance: Number(body.shared_fund_balance || 0),
      });
      return jsonFn({ data: created }, 201);
    }
    if (method === 'POST' && subPath === '/family/join') {
      const famRateKey = `pf_fam:${clientIp}:${user.id}`;
      const rate = await checkLoginRateLimit(env.DB, famRateKey);
      if (!rate.allowed) {
        return jsonFn({ error: `Quá nhiều lần thử mã mời gia đình. Thử lại sau ${rate.retryAfterSec}s.` }, 429, {
          'Retry-After': String(rate.retryAfterSec),
        });
      }
      const body = await readJsonObj(request);
      try {
        const group = await inviteOrJoinFamilyGroup(env.DB, user, {
          invite_code: typeof body.invite_code === 'string' ? body.invite_code : undefined,
          family_group_id: typeof body.family_group_id === 'string' ? body.family_group_id : undefined,
          invite_email: typeof body.invite_email === 'string' ? body.invite_email : undefined,
          role: typeof body.role === 'string' ? (body.role as never) : undefined,
        });
        await clearLoginFailures(env.DB, famRateKey);
        return jsonFn({ data: group });
      } catch (err) {
        await recordLoginFailure(env.DB, famRateKey);
        throw err;
      }
    }

    // Notifications
    if (method === 'GET' && subPath === '/notifications') {
      return jsonFn({ data: await listNotifications(env.DB, user.id) });
    }
    const notifReadMatch = subPath.match(/^\/notifications\/([a-zA-Z0-9_-]+)\/read$/);
    if (method === 'POST' && notifReadMatch) {
      await markNotificationRead(env.DB, user.id, notifReadMatch[1] === 'all' ? 'all' : notifReadMatch[1]);
      return jsonFn({ ok: true });
    }

    // AI Financial Assistant (Read-Only)
    if (method === 'POST' && subPath === '/ai/ask') {
      assertPlanAllows(user.plan_tier, 'aiAssistant');
      const body = await readJsonObj(request);
      const question = String(body.question || '').trim();
      if (!question) return jsonFn({ error: 'Vui lòng nhập câu hỏi tài chính' }, 400);
      const dashboard = await getFinanceDashboard(env.DB, user, 'month');
      const settings = await getSettings(env.DB, env);
      const reply = await answerFinanceQuestion({
        question,
        dashboard,
        locale: user.locale,
        ai: settings.ai_fallback_enabled ? env.AI : undefined,
        aiModel: settings.ai_model,
      });
      return jsonFn({ data: reply });
    }

    // Privacy: Backup Export, Restore & Permanent User Deletion
    if (method === 'GET' && subPath === '/privacy/export') {
      const backup = await exportUserPrivacyBackup(env.DB, user.id);
      return jsonFn({ data: backup });
    }
    if (method === 'POST' && subPath === '/privacy/restore') {
      const body = await readJsonObj(request);
      assertNoForbiddenBankSecrets(body);
      const result = await restoreUserPrivacyBackup(env.DB, user, body, cryptoSecret);
      return jsonFn({ data: result });
    }
    if (method === 'DELETE' && subPath === '/privacy/delete-account') {
      await permanentlyDeleteFinanceUser(env.DB, user.id);
      return jsonFn({ ok: true }, 200, {
        'Set-Cookie': makeCookieHeader(request, '', 0),
      });
    }

    return jsonFn({ error: 'Endpoint Pay Finance không tồn tại' }, 404);
  } catch (err) {
    if (err instanceof FinanceServiceError) {
      return jsonFn({ error: err.message }, err.status);
    }
    if (err instanceof Error && /Pay Finance|không|Invalid|Mật khẩu|Email/i.test(err.message)) {
      return jsonFn({ error: err.message }, 400);
    }
    return jsonFn({ error: 'Lỗi xử lý nghiệp vụ Pay Finance' }, 500);
  }
}
