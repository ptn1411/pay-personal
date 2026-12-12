import React, { useEffect, useState } from 'react';
import {
  Volume2,
  Play,
  Pause,
  Square,
  SkipBack,
  SkipForward,
  Printer,
  ShieldCheck,
  Radio,
  Settings,
  Sun,
  FileText,
  Bell,
} from 'lucide-react';
import type { TransactionRecord } from '../../shared/types';
import { formatVND } from '../../shared/vietqr';
import {
  amountToVietnameseWords,
  buildTransactionSpeechText,
  buildTransactionTtsPrompt,
} from '../../shared/vn-speech';
import { api } from '../api';
import {
  getVietnameseVoices,
  pauseSpeech,
  playTingTingSound,
  resumeSpeech,
  seekSpeechSentence,
  skipSpeechSentence,
  speakVietnamese,
  stopSpeech,
  subscribeVietnameseVoices,
  unlockAudioEngine,
  useSpeechPlayer,
  type NativeVoiceOption,
} from '../audio';
import { useToast } from '../components/Toast';
import {
  getActivePushSubscription,
  isWebPushSupported,
  subscribeDevicePush,
  unsubscribeDevicePush,
} from '../push';
import {
  loadVoicePrefs,
  saveVoicePrefs,
  VOICE_PREFS_EVENT,
  type RealtimeStatus,
  type SpeechEngineMode,
  type VoicePrefs,
} from '../realtime';
import { BankBadge, formatShortDateTime } from './DashboardView';
import type { SettingsSection } from './SettingsView';

export function VoiceAnnouncerView({
  refreshTrigger = 0,
  realtimeStatus,
  lastRealtimeTx,
  googleTtsConfigured = false,
  onPrintTransaction,
  onOpenSettings,
}: {
  refreshTrigger?: number;
  realtimeStatus: RealtimeStatus;
  lastRealtimeTx: TransactionRecord | null;
  googleTtsConfigured?: boolean;
  onPrintTransaction?: (tx: TransactionRecord) => void;
  onOpenSettings?: (section?: SettingsSection) => void;
}) {
  const [prefs, setPrefs] = useState<VoicePrefs>(() => loadVoicePrefs());
  const [nativeVoices, setNativeVoices] = useState<NativeVoiceOption[]>(() => getVietnameseVoices());
  const player = useSpeechPlayer();
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [wakeLockActive, setWakeLockActive] = useState(false);
  const [creditTxs, setCreditTxs] = useState<TransactionRecord[] | null>(null);
  const [recentError, setRecentError] = useState(false);
  const [sampleAmount, setSampleAmount] = useState(284416);
  const [sampleBank, setSampleBank] = useState('MoMo');
  const [sampleOrder, setSampleOrder] = useState('DH1024');
  const [customArticleText, setCustomArticleText] = useState(
    'Xin chào quý khách. Hệ thống loa đọc tiền về đã nâng cấp công nghệ tách câu tiếng Việt thông minh. Vui lòng quét mã VietQR tại quầy để thanh toán nhanh chóng!',
  );
  const [readingReport, setReadingReport] = useState(false);
  const [pushSupported] = useState(() => isWebPushSupported());
  const [pushActive, setPushActive] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [testingPush, setTestingPush] = useState(false);
  const { notify } = useToast();

  useEffect(() => {
    if (!pushSupported) return;
    void getActivePushSubscription().then((sub) => setPushActive(Boolean(sub)));
  }, [pushSupported]);

  const updatePrefs = (patch: Partial<VoicePrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveVoicePrefs(next);
      return next;
    });
  };

  useEffect(() => {
    const onExternalPrefs = (e: Event) => {
      const custom = e as CustomEvent<VoicePrefs>;
      if (custom.detail) setPrefs(custom.detail);
    };
    window.addEventListener(VOICE_PREFS_EVENT, onExternalPrefs);
    const unsubVoices = subscribeVietnameseVoices(setNativeVoices);
    return () => {
      window.removeEventListener(VOICE_PREFS_EVENT, onExternalPrefs);
      unsubVoices();
    };
  }, []);

  useEffect(() => {
    let active = true;
    setRecentError(false);
    void api.listTransactions({ page: 1, limit: 15, type: 'credit' })
      .then((res) => { if (active) setCreditTxs(res.data); })
      .catch(() => { if (active) setRecentError(true); });
    return () => { active = false; };
  }, [refreshTrigger, lastRealtimeTx?.id]);

  const handleActivateSpeaker = async () => {
    await unlockAudioEngine();
    setAudioUnlocked(true);
    updatePrefs({ chimeEnabled: true, voiceEnabled: true });

    const navWithWakeLock = navigator as Navigator & {
      wakeLock?: {
        request: (type: 'screen') => Promise<{
          release: () => Promise<void>;
          addEventListener?: (e: string, cb: () => void) => void;
        }>;
      };
    };
    if (navWithWakeLock.wakeLock?.request) {
      try {
        const sentinel = await navWithWakeLock.wakeLock.request('screen');
        setWakeLockActive(true);
        sentinel.addEventListener?.('release', () => setWakeLockActive(false));
      } catch {
        // Wake lock not permitted or unsupported
      }
    }

    speakVietnamese('Loa thông báo tiền về đã sẵn sàng', {
      rate: prefs.rate,
      pitch: prefs.pitch,
      volume: prefs.volume,
      voicePreset: prefs.voicePreset,
      engineMode: prefs.engineMode,
      nativeVoiceURI: prefs.nativeVoiceURI,
      playChimeFirst: true,
      interruptCurrent: true,
    });
    notify('Đã bật loa đọc tiền về tiếng Việt');
  };

  const handleTestSpeak = async () => {
    await unlockAudioEngine();
    setAudioUnlocked(true);
    const ttsPrompt = buildTransactionTtsPrompt(
      {
        amount: sampleAmount,
        transaction_type: 'credit',
        bank_name: sampleBank,
        order_id: sampleOrder,
      },
      { includeBank: prefs.includeBank, includeOrder: prefs.includeOrder },
    );
    if (prefs.voiceEnabled) {
      speakVietnamese(ttsPrompt, {
        rate: prefs.rate,
        pitch: prefs.pitch,
        volume: prefs.volume,
        voicePreset: prefs.voicePreset,
        engineMode: prefs.engineMode,
        nativeVoiceURI: prefs.nativeVoiceURI,
        playChimeFirst: prefs.chimeEnabled,
        interruptCurrent: true,
      });
    } else if (prefs.chimeEnabled) {
      playTingTingSound(prefs.volume);
    }
  };

  const handleSpeakArticle = async (textToRead: string, chimeFirst = false) => {
    await unlockAudioEngine();
    setAudioUnlocked(true);
    speakVietnamese(textToRead, {
      rate: prefs.rate,
      pitch: prefs.pitch,
      volume: prefs.volume,
      voicePreset: prefs.voicePreset,
      engineMode: prefs.engineMode,
      nativeVoiceURI: prefs.nativeVoiceURI,
      playChimeFirst: chimeFirst,
      interruptCurrent: true,
    });
  };

  const handleSpeakDailyReport = async () => {
    setReadingReport(true);
    try {
      const res = await api.dashboard();
      const d = res.data;
      const lines = [
        `Báo cáo doanh thu hôm nay: Có tổng cộng ${d.today_count} giao dịch.`,
        `Tổng tiền vào là ${amountToVietnameseWords(d.today_credit)}.`,
        d.today_debit > 0
          ? `Tổng tiền ra là ${amountToVietnameseWords(d.today_debit)}.`
          : 'Không có khoản chi nào trong ngày.',
      ];
      if (d.account_summaries.length > 0) {
        const topAcc = d.account_summaries[0];
        if (topAcc.latest_balance !== null) {
          lines.push(
            `Số dư tài khoản ${topAcc.bank_name} hiện tại là ${amountToVietnameseWords(topAcc.latest_balance)}.`,
          );
        }
      }
      const reportText = lines.join(' ');
      setCustomArticleText(reportText);
      await handleSpeakArticle(reportText, prefs.chimeEnabled);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể tải báo cáo hôm nay', 'error');
    } finally {
      setReadingReport(false);
    }
  };

  const replayTransaction = async (tx: TransactionRecord) => {
    await unlockAudioEngine();
    setAudioUnlocked(true);
    const ttsPrompt = buildTransactionTtsPrompt(tx, {
      includeBank: prefs.includeBank,
      includeOrder: prefs.includeOrder,
    });
    speakVietnamese(ttsPrompt, {
      rate: prefs.rate,
      pitch: prefs.pitch,
      volume: prefs.volume,
      voicePreset: prefs.voicePreset,
      engineMode: prefs.engineMode,
      nativeVoiceURI: prefs.nativeVoiceURI,
      playChimeFirst: prefs.chimeEnabled,
      interruptCurrent: true,
    });
  };

  const toggleWebPush = async () => {
    setPushBusy(true);
    try {
      if (pushActive) {
        const endpoint = await unsubscribeDevicePush();
        if (endpoint) {
          await api.unsubscribeWebPush(endpoint);
        }
        setPushActive(false);
        notify('Đã tắt Web Push trên thiết bị này');
      } else {
        const keyRes = await api.getVapidPublicKey();
        const sub = await subscribeDevicePush(keyRes.data.public_key);
        await api.subscribeWebPush(sub);
        setPushActive(true);
        notify('Đã bật thông báo đẩy màn hình khoá', 'ok');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể cấu hình Web Push', 'error');
    } finally {
      setPushBusy(false);
    }
  };

  const handleSendTestPush = async () => {
    setTestingPush(true);
    try {
      const res = await api.sendTestWebPush();
      notify(`Đã gửi Web Push thử nghiệm tới ${res.data.sent} thiết bị`, res.data.sent > 0 ? 'ok' : 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể gửi Web Push thử nghiệm', 'error');
    } finally {
      setTestingPush(false);
    }
  };

  const sampleSentence = buildTransactionSpeechText(
    {
      amount: sampleAmount,
      transaction_type: 'credit',
      bank_name: sampleBank,
      order_id: sampleOrder,
    },
    { includeBank: prefs.includeBank, includeOrder: prefs.includeOrder },
  );

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Loa đọc tiền về</h1>
          <p>
            Phát chuông Ting Ting và đọc rõ số tiền tiếng Việt ngay khi khách chuyển khoản vào tài khoản.
          </p>
        </div>
        <div className="header-actions">
          {wakeLockActive && (
            <span className="badge badge-success">
              <Sun size={12} aria-hidden="true" />
              <span>Giữ màn hình sáng</span>
            </span>
          )}
          <span className={`rt-badge rt-${realtimeStatus}`}>
            <Radio size={13} aria-hidden="true" />
            <span>
              {realtimeStatus === 'live'
                ? 'Đang nhận trực tiếp'
                : realtimeStatus === 'connecting'
                  ? 'Đang kết nối...'
                  : 'Tạm ngắt kết nối'}
            </span>
          </span>
          {onOpenSettings && (
            <button type="button" className="btn btn-sm" onClick={() => onOpenSettings('alerts')}>
              <Settings size={13} aria-hidden="true" />
              <span>Cài đặt nâng cao →</span>
            </button>
          )}
        </div>
      </header>

      <div className="grid-2">
        {/* Left: Primary Voice Controls */}
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Điều khiển loa &amp; Giọng đọc</h2>
            </div>
            <span className={audioUnlocked && (prefs.voiceEnabled || prefs.chimeEnabled) ? 'badge badge-success' : 'badge badge-neutral'}>
              {audioUnlocked && (prefs.voiceEnabled || prefs.chimeEnabled) ? 'Loa sẵn sàng' : (audioUnlocked ? 'Loa đang tắt' : 'Bấm Phát thử để kích hoạt loa')}
            </span>
          </div>

          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <label className="switch-row" style={{ cursor: 'pointer' }}>
              <div className="switch-copy">
                <strong>Bật chuông Ting Ting</strong>
                <span>Phát tiếng chuông báo hiệu ngay khi có tiền vào</span>
              </div>
              <input
                type="checkbox"
                checked={prefs.chimeEnabled}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  updatePrefs({ chimeEnabled: enabled });
                  if (enabled) {
                    void unlockAudioEngine();
                    setAudioUnlocked(true);
                  }
                }}
              />
            </label>

            <label className="switch-row" style={{ cursor: 'pointer' }}>
              <div className="switch-copy">
                <strong>Bật giọng đọc tiếng Việt</strong>
                <span>Tự động đọc số tiền và ngân hàng vừa nhận</span>
              </div>
              <input
                type="checkbox"
                checked={prefs.voiceEnabled}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  updatePrefs({ voiceEnabled: enabled });
                  if (enabled) {
                    void unlockAudioEngine();
                    setAudioUnlocked(true);
                  }
                }}
              />
            </label>

            <div
              className="flat-well"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ flex: '1 1 200px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: '13.5px' }}>
                  <Bell size={14} aria-hidden="true" />
                  <span>Thông báo đẩy màn hình khoá</span>
                </div>
                <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: 2 }}>
                  Báo +Số tiền &amp; mã đơn ngay cả khi tắt màn hình (ẩn số dư gốc để bảo mật).
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={pushActive ? 'btn btn-sm' : 'btn btn-primary btn-sm'}
                  disabled={!pushSupported || pushBusy}
                  onClick={() => void toggleWebPush()}
                >
                  <Bell size={13} aria-hidden="true" />
                  <span>
                    {!pushSupported
                      ? 'Trình duyệt không hỗ trợ'
                      : pushBusy
                        ? 'Đang xử lý...'
                        : pushActive
                          ? 'Đang bật · Tắt Push'
                          : 'Bật thông báo màn hình khoá'}
                  </span>
                </button>
                {pushActive && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={testingPush}
                    onClick={() => void handleSendTestPush()}
                  >
                    <span>{testingPush ? 'Đang gửi...' : 'Gửi thử Push'}</span>
                  </button>
                )}
              </div>
            </div>

            <div className="form-grid">
              <label className="field">
                <span className="field-label">
                  Nguồn giọng đọc{googleTtsConfigured && ' · Đã kết nối Google'}
                </span>
                <select
                  className="select"
                  value={prefs.engineMode}
                  onChange={(e) => updatePrefs({ engineMode: e.target.value as SpeechEngineMode })}
                >
                  <option value="hybrid">Tự động kết hợp (Khuyên dùng)</option>
                  <option value="cloud">Giọng Google trực tuyến</option>
                  <option value="native">Giọng trên thiết bị ({nativeVoices.length})</option>
                </select>
              </label>

              <label className="field">
                <span className="field-label">Âm lượng ({Math.round(prefs.volume * 100)}%)</span>
                <input
                  type="range"
                  min={0.1}
                  max={1}
                  step={0.05}
                  value={prefs.volume}
                  onChange={(e) => updatePrefs({ volume: Number(e.target.value) })}
                />
              </label>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-primary" onClick={() => void handleTestSpeak()}>
                <Play size={14} aria-hidden="true" />
                <span>Phát thử giọng đọc</span>
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  void unlockAudioEngine();
                  setAudioUnlocked(true);
                  playTingTingSound(prefs.volume);
                }}
              >
                <Volume2 size={14} aria-hidden="true" />
                <span>Thử chuông</span>
              </button>
              <button
                type="button"
                className="btn"
                disabled={readingReport}
                onClick={() => void handleSpeakDailyReport()}
              >
                <FileText size={14} aria-hidden="true" />
                <span>{readingReport ? 'Đang đọc...' : 'Đọc doanh thu hôm nay'}</span>
              </button>
            </div>

            {(player.status !== 'idle' || player.sentences.length > 0) && (
              <div
                className="flat-well"
                role="region"
                aria-label="Điều khiển phát giọng đọc"
                style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
              >
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    {player.status === 'paused' ? (
                      <button type="button" className="btn btn-primary btn-sm" onClick={resumeSpeech}>
                        <Play size={13} aria-hidden="true" />
                        <span>Tiếp tục</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={player.status !== 'playing'}
                        onClick={pauseSpeech}
                      >
                        <Pause size={13} aria-hidden="true" />
                        <span>Tạm dừng</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={player.sentences.length <= 1 || player.sentenceIndex <= 0}
                      onClick={() => skipSpeechSentence(-1)}
                      aria-label="Câu trước"
                    >
                      <SkipBack size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={player.sentences.length <= 1 || player.sentenceIndex >= player.sentences.length - 1}
                      onClick={() => skipSpeechSentence(1)}
                      aria-label="Câu tiếp"
                    >
                      <SkipForward size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={player.status === 'idle'}
                      onClick={stopSpeech}
                    >
                      <Square size={13} aria-hidden="true" />
                      <span>Dừng</span>
                    </button>
                  </div>
                  {player.activeVoiceLabel && (
                    <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                      {player.activeVoiceLabel} · {player.sentenceIndex + 1}/{player.sentences.length}
                    </span>
                  )}
                </div>

                {player.sentences.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: '13px', lineHeight: 1.55 }}>
                    {player.sentences.map((sent, idx) => {
                      const isCurrent = idx === player.sentenceIndex;
                      const showWordHighlight =
                        isCurrent &&
                        player.wordCharIndex >= 0 &&
                        player.wordCharLength > 0 &&
                        player.wordCharIndex < sent.length;
                      const beforeWord = showWordHighlight ? sent.slice(0, player.wordCharIndex) : '';
                      const activeWord = showWordHighlight
                        ? sent.slice(player.wordCharIndex, player.wordCharIndex + player.wordCharLength)
                        : '';
                      const afterWord = showWordHighlight
                        ? sent.slice(player.wordCharIndex + player.wordCharLength)
                        : '';
                      return (
                        <button
                          key={`${idx}-${sent.slice(0, 12)}`}
                          type="button"
                          onClick={() => seekSpeechSentence(idx)}
                          style={{
                            textAlign: 'left',
                            border: 'none',
                            background: isCurrent ? 'var(--brand-soft)' : 'transparent',
                            color: isCurrent ? 'var(--brand-ink)' : 'var(--ink-secondary)',
                            fontWeight: isCurrent ? 600 : 400,
                            padding: '4px 8px',
                            borderRadius: 6,
                            cursor: 'pointer',
                            fontFamily: 'inherit',
                            fontSize: 'inherit',
                          }}
                        >
                          {showWordHighlight ? (
                            <>
                              {beforeWord}
                              <mark
                                style={{
                                  background: 'var(--brand)',
                                  color: '#ffffff',
                                  padding: '0 4px',
                                  borderRadius: 4,
                                }}
                              >
                                {activeWord}
                              </mark>
                              {afterWord}
                            </>
                          ) : (
                            sent
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            <details className="raw-details">
              <summary>
                <span>Khắc phục lỗi tự phát trên trình duyệt &amp; Tuỳ chỉnh câu thử</span>
              </summary>
              <div className="raw-details-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
                  <div>• Trình duyệt chặn tự phát âm thanh nếu bạn chưa chạm vào trang: hãy bấm <strong>Phát thử giọng đọc</strong> hoặc nút mở khoá bên dưới khi mới mở ca.</div>
                  <div>• Trên iPhone / iPad, hãy gạt tắt chế độ Im lặng bên hông máy và giữ tab này sáng trên màn hình quầy.</div>
                </div>
                <div>
                  <button type="button" className="btn btn-sm" onClick={() => void handleActivateSpeaker()}>
                    <Volume2 size={13} aria-hidden="true" />
                    <span>Mở khoá loa &amp; Giữ sáng màn hình</span>
                  </button>
                </div>

                <hr className="section-divider" />

                <div className="form-grid-3">
                  <label className="field">
                    <span className="field-label">Số tiền thử (VND)</span>
                    <input
                      type="number"
                      min={0}
                      step={1000}
                      className="input mono"
                      value={sampleAmount}
                      onChange={(e) => setSampleAmount(Math.max(0, Number(e.target.value)))}
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">Ngân hàng</span>
                    <input
                      className="input"
                      value={sampleBank}
                      onChange={(e) => setSampleBank(e.target.value)}
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">Mã đơn</span>
                    <input
                      className="input mono"
                      value={sampleOrder}
                      onChange={(e) => setSampleOrder(e.target.value)}
                    />
                  </label>
                </div>

                <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
                  Câu sẽ đọc: <strong>"{sampleSentence}"</strong>
                </div>

                <label className="field">
                  <span className="field-label">Đọc thử đoạn văn / lời chào tuỳ chọn</span>
                  <textarea
                    className="textarea"
                    rows={2}
                    value={customArticleText}
                    onChange={(e) => setCustomArticleText(e.target.value)}
                  />
                </label>
                <div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!customArticleText.trim()}
                    onClick={() => void handleSpeakArticle(customArticleText, false)}
                  >
                    <Play size={13} aria-hidden="true" />
                    <span>Đọc đoạn văn trên</span>
                  </button>
                </div>
              </div>
            </details>
          </div>
        </section>

        {/* Right: Live Recent Credit Log with Replay & Print */}
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>15 khoản tiền vào gần nhất</h2>
            </div>
            <span className="badge badge-neutral">
              <ShieldCheck size={12} aria-hidden="true" />
              <span>{creditTxs ? `${creditTxs.length} giao dịch` : '—'}</span>
            </span>
          </div>

          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {recentError ? <p role="alert">Không tải được lịch sử tiền vào. Hãy bấm Làm mới.</p> : !creditTxs ? (
              <div className="skeleton load-placeholder" role="status" aria-label="Đang tải tiền vào" />
            ) : creditTxs.length === 0 ? (
              <div className="empty-state">
                <h3>Chưa có giao dịch tiền vào</h3>
                <p>Giao dịch chuyển khoản đến sẽ hiện trực tiếp tại đây và tự động phát loa.</p>
              </div>
            ) : (
              creditTxs.map((tx) => {
                const dt = formatShortDateTime(tx.transaction_date);
                return (
                  <div key={tx.id} className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <BankBadge code={tx.bank_code} name={tx.bank_name} />
                        <span className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                          {dt.time} · {dt.date}
                        </span>
                      </div>
                      <strong className="amount-credit mono" style={{ fontSize: '15px' }}>
                        +{formatVND(tx.amount)}
                      </strong>
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                        {tx.order_id ? `Mã: ${tx.order_id}` : tx.description?.slice(0, 48) || '—'}
                      </span>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button type="button" className="btn btn-sm" onClick={() => void replayTransaction(tx)}>
                          <Volume2 size={13} aria-hidden="true" />
                          <span>Đọc lại</span>
                        </button>
                        {onPrintTransaction && <button type="button" className="btn btn-sm" onClick={() => onPrintTransaction(tx)}>
                          <Printer size={13} aria-hidden="true" />
                          <span>In</span>
                        </button>}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
