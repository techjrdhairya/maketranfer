import React, { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowLeft,
  ArrowUpRight,
  Ban,
  Bell,
  BellOff,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderUp,
  History,
  Inbox,
  Link2,
  Loader2,
  Lock,
  Pencil,
  QrCode,
  RefreshCw,
  Send,
  ShieldCheck,
  Star,
  StickyNote,
  Trash2,
  UploadCloud,
  Wifi,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import { useDevices, SendJob } from '../context/DeviceContext';
import { useT } from '../i18n';
import { LockBadge, LookalikeBadge, MyDevicesPanel, NearbyPanel, PairPanel, RoomsPanel, RulesPanel } from './DevicesExtras';
import { LookupResult, ServerHistoryItem, TransferInfo, formatDeviceId, historyClear, historyGet, isCompleteDeviceId } from '../lib/devices';
import { getEffectiveBaseUrl } from '../lib/api';
import { formatBytes, formatDate, formatTimeRemaining } from '../lib/format';
import { RecentDevice, forgetDevice, getRecentDevices, rememberDevice, toggleFavorite } from '../lib/recents';
import { zipEntries } from '../lib/zip';
import { ActivityItem, clearActivity, getActivity } from '../lib/activity';
import { disablePush, enableNotifications, enablePush, getAlertPrefs, notificationState, pushSupported, pushWanted, setAlertPrefs } from '../lib/alerts';
import { pushSubscribeApi, pushUnsubscribeApi } from '../lib/devices';

const SHARE_CACHE = 'mt-share-v1'; // filled by the service worker when files are shared to the installed app

// Only types that are safe to open from a blob: URL in a new tab (never HTML or SVG, which could run scripts).
const SAFE_PREVIEW = /^(image\/(png|jpe?g|gif|webp|bmp|avif)|application\/pdf|video\/(mp4|webm|quicktime)|audio\/(mpeg|mp3|wav|ogg|webm|mp4|x-m4a)|text\/plain)$/i;
const canPreview = (type?: string) => !!type && SAFE_PREVIEW.test(type.split(';')[0].trim());

function formatEta(sec: number): string {
  if (sec < 60) return `${Math.max(1, sec)}s`;
  const m = Math.floor(sec / 60);
  return m < 60 ? `${m}m ${sec % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

interface DevicesPageProps {
  onBack: () => void;
}

const CONNECTION_LABEL: Record<string, { text: 'conn.online' | 'conn.connecting' | 'conn.offline' | 'conn.starting'; cls: string }> = {
  online: { text: 'conn.online', cls: 'bg-emerald-400/20 text-emerald-50 border-emerald-300/40' },
  connecting: { text: 'conn.connecting', cls: 'bg-white/15 text-white border-white/30' },
  offline: { text: 'conn.offline', cls: 'bg-red-400/25 text-red-50 border-red-300/40' },
  idle: { text: 'conn.starting', cls: 'bg-white/15 text-white border-white/30' },
};

export const DevicesPage: React.FC<DevicesPageProps> = ({ onBack }) => {
  const dev = useDevices();
  const t = useT();
  const { identity, settings, connection, connectionError, config } = dev;

  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = useCallback((type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 5000);
  }, []);

  // Start the connection (first visit creates the device ID)
  useEffect(() => {
    dev.enable();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------- this device ----------
  const baseUrl = getEffectiveBaseUrl(null);
  const [qr, setQr] = useState('');
  const [copied, setCopied] = useState<'id' | 'link' | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');

  useEffect(() => {
    if (!identity) return;
    QRCode.toDataURL(`${baseUrl}/to/${identity.deviceId}`, { width: 240, margin: 1, color: { dark: '#0f172a', light: '#ffffff' } })
      .then(setQr)
      .catch(() => setQr(''));
  }, [identity?.deviceId, baseUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  const copy = (what: 'id' | 'link') => {
    if (!identity) return;
    navigator.clipboard?.writeText(what === 'id' ? identity.deviceId : `${baseUrl}/to/${identity.deviceId}`);
    setCopied(what);
    setTimeout(() => setCopied(null), 1800);
  };

  const saveName = async () => {
    const name = nameDraft.trim();
    setEditingName(false);
    if (!name || name === identity?.name) return;
    try {
      await dev.updateSettings({ name });
      showToast('ok', t('dev.nameUpdated'));
    } catch (e: any) {
      showToast('err', e?.message || t('dev.renameFail'));
    }
  };

  // ---------- send ----------
  const [target, setTarget] = useState(() => {
    const to = new URLSearchParams(window.location.search).get('to');
    return to ? formatDeviceId(to) : '';
  });
  const [lookup, setLookup] = useState<{ loading: boolean; result?: LookupResult; error?: string }>({ loading: false });
  const [files, setFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const autoSend = useRef(false); // true when files were picked after a valid ID was already entered
  const [recents, setRecents] = useState<RecentDevice[]>(() => getRecentDevices());
  const folderInput = useRef<HTMLInputElement>(null);
  const [zipping, setZipping] = useState(false);
  const [activity, setActivity] = useState<ActivityItem[]>(() => getActivity());
  const [activityOpen, setActivityOpen] = useState(false);
  const [serverHist, setServerHist] = useState<ServerHistoryItem[] | null>(null);
  const loadServerHist = useCallback(async () => {
    if (!identity || !settings.historyOptIn) { setServerHist(null); return; }
    try { setServerHist((await historyGet(identity)).items); } catch { setServerHist(null); }
  }, [identity, settings.historyOptIn]);
  useEffect(() => { if (activityOpen) void loadServerHist(); }, [activityOpen, loadServerHist]);
  const toggleHistory = async (on: boolean) => {
    if (!identity) return;
    try {
      const r = await historyGet(identity, on);
      setServerHist(on ? r.items : null);
      await dev.refreshInbox();
      showToast('ok', on ? t('hist.on') : t('hist.off'));
    } catch (e: any) { showToast('err', e?.message || t('common.error')); }
  };
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState('');
  const [alertPrefs, setAlertPrefsState] = useState(getAlertPrefs);
  const [notifState, setNotifState] = useState(notificationState);
  const [pushOn, setPushOn] = useState(() => pushWanted() && notificationState() === 'granted');
  const togglePush = async (on: boolean) => {
    const id = dev.identity; const key = dev.config.push;
    if (!id || !key) return;
    try {
      if (on) {
        const ok = await enablePush(key, (sub) => pushSubscribeApi(id, sub));
        setPushOn(ok); setNotifState(notificationState());
        if (!ok) showToast('err', t('dev.pushDenied'));
      } else { await disablePush((ep) => pushUnsubscribeApi(id, ep)); setPushOn(false); }
    } catch (e: any) { showToast('err', e?.message || t('common.error')); }
  };
  // On phones the page is split into tabs so it is not one very long scroll; on desktop everything shows.
  type MobileTab = 'send' | 'inbox' | 'connect' | 'settings';
  const [tab, setTab] = useState<MobileTab>(() => {
    const q = new URLSearchParams(window.location.search);
    const want = q.get('tab');
    if (want === 'inbox' || want === 'connect' || want === 'settings' || want === 'send') return want;
    return q.get('room') ? 'connect' : 'send';
  });
  const vis = (name: MobileTab) => (tab === name ? '' : 'hidden lg:block');
  const [qrOpen, setQrOpen] = useState(false);

  const runLookup = useCallback(
    async (id: string) => {
      setLookup((prev) => ({ ...prev, loading: true, error: undefined }));
      try {
        const result = await dev.lookup(id);
        setLookup({ loading: false, result });
      } catch (e: any) {
        setLookup({ loading: false, error: e?.message || t('dev.lookupFail') });
      }
    },
    [dev]
  );

  useEffect(() => {
    if (!isCompleteDeviceId(target)) {
      setLookup({ loading: false });
      return;
    }
    const t = setTimeout(() => runLookup(target), 300);
    const poll = setInterval(() => runLookup(target), 20000); // keep the online/offline state fresh
    return () => {
      clearTimeout(t);
      clearInterval(poll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  const addFiles = (list: FileList | File[] | null) => {
    // Copy right away: a FileList from <input>/drop is "live" and is emptied as soon as the input is reset,
    // which happens before React runs the state updater below.
    const picked = list ? Array.from(list) : [];
    if (picked.length === 0) return;
    if (isCompleteDeviceId(target)) autoSend.current = true;
    setFiles((prev) => {
      const next = [...prev];
      for (const f of picked) {
        if (!next.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified)) next.push(f);
      }
      return next;
    });
  };

  const isSelf = identity && formatDeviceId(target) === identity.deviceId;
  const target_ok = !!lookup.result?.exists && !isSelf;
  // The live connection is only needed for direct sends; without it the file goes through the server inbox.
  const canSend = target_ok && files.length > 0 && !sending && !!identity;

  const doSend = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      const batch = files;
      setFiles([]);
      if (lookup.result?.exists) {
        rememberDevice(formatDeviceId(target), lookup.result.name || target);
        setRecents(getRecentDevices());
      }
      await dev.sendFiles(target, batch);
    } catch (e: any) {
      showToast('err', e?.message || t('dev.sendFail'));
    } finally {
      setSending(false);
    }
  };

  const sendNote = () => {
    const text = noteText.trim();
    if (!text) return;
    const isLink = /^https?:\/\/\S+$/i.test(text);
    const stamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }).replace(/[^0-9A-Za-z]+/g, '-').replace(/^-|-$/g, '');
    const file = new File([text], `${isLink ? 'Link' : 'Note'} ${stamp}.txt`, { type: 'text/plain', lastModified: Date.now() });
    if (isCompleteDeviceId(target)) autoSend.current = true;
    setFiles((p) => [...p, file]);
    setNoteText('');
    setNoteOpen(false);
  };

  // Folder: zipped in the browser (no compression) and staged as a single .zip file
  const addFolder = async (list: FileList | null) => {
    const picked = list ? Array.from(list) : []; // copy first: the input's FileList is live
    const entries = picked
      .map((f) => ({ path: (f as any).webkitRelativePath || f.name, file: f }))
      .filter((e) => !/(^|\/)(\.DS_Store|Thumbs\.db)$/i.test(e.path));
    if (entries.length === 0) return;
    const root = entries[0].path.split('/')[0] || 'Folder';
    setZipping(true);
    try {
      const zip = await zipEntries(entries, `${root}.zip`);
      addFiles([zip]);
      showToast('ok', t('dev.zipped', { root, n: entries.length }));
    } catch (e: any) {
      showToast('err', e?.message || t('dev.zipFail'));
    } finally {
      setZipping(false);
    }
  };

  useEffect(() => {
    const refresh = () => setActivity(getActivity());
    window.addEventListener('maketransfer:activity_updated', refresh);
    return () => window.removeEventListener('maketransfer:activity_updated', refresh);
  }, []);

  // Paste a screenshot / file anywhere on the page to stage it; pasted text opens the note box.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const el = document.activeElement as HTMLElement | null;
      const typing = !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && (el as HTMLInputElement).type !== 'file'));
      const pasted = Array.from(e.clipboardData?.files || []);
      if (pasted.length > 0) {
        e.preventDefault();
        const stamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }).replace(/[^0-9A-Za-z]+/g, '-').replace(/^-|-$/g, '');
        addFiles(
          pasted.map((f, i) => {
            if (f.name && f.name !== 'image.png') return f;
            const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
            return new File([f], `Pasted ${stamp}${pasted.length > 1 ? `-${i + 1}` : ''}.${ext}`, { type: f.type, lastModified: Date.now() });
          })
        );
        return;
      }
      const text = e.clipboardData?.getData('text/plain');
      if (text && text.trim() && !typing) {
        e.preventDefault();
        setNoteOpen(true);
        setNoteText((prev) => (prev ? `${prev}\n${text}` : text));
      }
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  // Files / text shared to the installed app (Android "Share" menu) arrive through the service worker.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.get('shared')) return;
    (async () => {
      const text = params.get('text');
      if (text) { setNoteOpen(true); setNoteText(text); }
      try {
        if ('caches' in window) {
          const cache = await caches.open(SHARE_CACHE);
          const got: File[] = [];
          for (const req of await cache.keys()) {
            const res = await cache.match(req);
            if (!res) continue;
            const blob = await res.blob();
            got.push(new File([blob], decodeURIComponent(res.headers.get('X-File-Name') || 'shared-file'), { type: blob.type, lastModified: Number(res.headers.get('X-Last-Modified')) || Date.now() }));
            await cache.delete(req);
          }
          if (got.length) addFiles(got);
        }
      } catch { /* nothing shared */ }
      params.delete('shared');
      params.delete('text');
      const qs = params.toString();
      window.history.replaceState({}, '', `/devices${qs ? `?${qs}` : ''}`);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Picking files after entering a valid ID sends them straight away (no extra click).
  useEffect(() => {
    if (autoSend.current && canSend) {
      autoSend.current = false;
      void doSend();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files, canSend]);

  // ---------- inbox actions ----------
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const run = async (key: string, fn: () => Promise<void>, okText?: string) => {
    setBusy((p) => ({ ...p, [key]: true }));
    try {
      await fn();
      if (okText) showToast('ok', okText);
    } catch (e: any) {
      showToast('err', e?.message || t('common.error'));
    } finally {
      setBusy((p) => {
        const n = { ...p };
        delete n[key];
        return n;
      });
    }
  };

  const [confirmRotate, setConfirmRotate] = useState(false);

  // With the opt-in server history on, show it (it already contains direct and server transfers); otherwise the local log
  const shownActivity: ActivityItem[] =
    settings.historyOptIn && serverHist
      ? serverHist.map((h) => ({ id: h.id, dir: h.dir, name: h.name, size: h.size, peerName: h.peerName, peerId: h.peerId, mode: h.mode, enc: h.enc, at: h.at }))
      : activity;
  const roomParam = new URLSearchParams(window.location.search).get('room');
  const connectionMeta = CONNECTION_LABEL[connection] || CONNECTION_LABEL.idle;
  const hasWork = dev.sends.length > 0;

  return (
    <div className="max-w-6xl mx-auto w-full px-4 sm:px-6 py-5 sm:py-8 space-y-4 sm:space-y-6">
      {/* Title */}
      <div>
        <button type="button" onClick={onBack} className="inline-flex items-center space-x-1.5 text-xs font-semibold text-stone-500 hover:text-stone-800 mb-2 cursor-pointer">
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>{t('dev.back')}</span>
        </button>
        <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-stone-900">{t('dev.title')}</h1>
        <p className="hidden sm:block text-sm text-stone-500 mt-1">{t('dev.subtitle')}</p>
      </div>

      {!identity && connection === 'offline' && (
        <div role="alert" className="flex items-center justify-between gap-3 px-4 py-3 bg-red-50 border border-red-200 text-red-700 rounded-2xl text-xs">
          <span className="flex items-center space-x-2">
            <WifiOff className="w-4 h-4 shrink-0" />
            <span>{connectionError || t('dev.noServer')} {t('dev.willRetry')}</span>
          </span>
        </div>
      )}

      {/* Phone tabs */}
      <nav aria-label={t('dev.title')} className="lg:hidden sticky top-[57px] sm:top-[65px] z-30 -mx-4 px-4 py-2 bg-slate-50/95 backdrop-blur border-b border-stone-200">
        <div className="grid grid-cols-4 gap-1 p-1 bg-stone-100 rounded-2xl">
          {([
            ['send', 'dev.tabSend', Send],
            ['inbox', 'dev.tabInbox', Inbox],
            ['connect', 'dev.tabConnect', Link2],
            ['settings', 'dev.tabSettings', ShieldCheck],
          ] as const).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => { setTab(id); window.scrollTo({ top: 0 }); }}
              aria-current={tab === id ? 'page' : undefined}
              className={`relative flex flex-col items-center gap-0.5 py-1.5 rounded-xl text-[11px] font-bold cursor-pointer transition-colors ${tab === id ? 'bg-white text-indigo-700 shadow-sm' : 'text-stone-500'}`}
            >
              <Icon className="w-4 h-4" />
              <span className="truncate max-w-full px-1">{t(label)}</span>
              {id === 'inbox' && dev.pendingCount > 0 && (
                <span className="absolute top-0.5 right-1.5 min-w-4 h-4 px-1 rounded-full bg-pink-600 text-white text-[9px] leading-4 text-center">{dev.pendingCount}</span>
              )}
            </button>
          ))}
        </div>
      </nav>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        {/* This device */}
        <section className={`min-w-0 lg:col-span-2 rounded-3xl bg-gradient-to-br from-indigo-600 via-violet-600 to-pink-600 text-white p-5 sm:p-6 shadow-xl shadow-indigo-500/20 space-y-4 sm:space-y-5 self-start ${vis('send')}`}>
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-widest text-white/70">{t('dev.thisDevice')}</span>
            <span className={`inline-flex items-center space-x-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold border ${connectionMeta.cls}`}>
              {connection === 'online' ? <Wifi className="w-3 h-3" /> : connection === 'offline' ? <WifiOff className="w-3 h-3" /> : <Loader2 className="w-3 h-3 animate-spin" />}
              <span>{t(connectionMeta.text)}</span>
            </span>
          </div>

          {identity ? (
            <>
              <div>
                <p className="text-[11px] text-white/70 mb-1">{t('dev.yourId')}</p>
                <p className="text-3xl sm:text-5xl font-black font-mono tracking-wider select-all">{identity.deviceId}</p>
              </div>

              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => copy('id')} className="inline-flex items-center space-x-1.5 px-3 py-2 bg-white/15 hover:bg-white/25 border border-white/25 rounded-xl text-xs font-bold cursor-pointer">
                  {copied === 'id' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copied === 'id' ? t('common.copied') : t('dev.copyId')}</span>
                </button>
                <button type="button" onClick={() => copy('link')} className="inline-flex items-center space-x-1.5 px-3 py-2 bg-white/15 hover:bg-white/25 border border-white/25 rounded-xl text-xs font-bold cursor-pointer">
                  {copied === 'link' ? <Check className="w-3.5 h-3.5" /> : <Link2 className="w-3.5 h-3.5" />}
                  <span>{copied === 'link' ? t('common.copied') : t('dev.copyLink')}</span>
                </button>
                <button type="button" onClick={() => setQrOpen((v) => !v)} aria-expanded={qrOpen} className="sm:hidden inline-flex items-center space-x-1.5 px-3 py-2 bg-white/15 hover:bg-white/25 border border-white/25 rounded-xl text-xs font-bold cursor-pointer">
                  <QrCode className="w-3.5 h-3.5" />
                  <span>{qrOpen ? t('dev.hideQr') : t('dev.showQr')}</span>
                </button>
              </div>

              <div className={`${qrOpen ? 'flex' : 'hidden'} sm:flex items-center gap-4`}>
                {qr && <img src={qr} alt={t('dev.qrAlt')} className="w-24 h-24 rounded-xl bg-white p-1.5 shrink-0" />}
                <p className="text-[11px] text-white/75 leading-relaxed">
                  {t('dev.qrHint')}
                </p>
              </div>

              <div className="pt-4 border-t border-white/20">
                <p className="text-[11px] text-white/70 mb-1">{t('dev.deviceName')}</p>
                {editingName ? (
                  <div className="flex items-center gap-2">
                    <input
                      autoFocus
                      value={nameDraft}
                      maxLength={40}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') saveName();
                        if (e.key === 'Escape') setEditingName(false);
                      }}
                      className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-white text-stone-900 text-sm focus:outline-none"
                    />
                    <button type="button" onClick={saveName} className="px-3 py-2 bg-white text-indigo-700 rounded-lg text-xs font-bold cursor-pointer">{t('common.save')}</button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setNameDraft(identity.name);
                      setEditingName(true);
                    }}
                    className="inline-flex items-center space-x-2 text-sm font-bold hover:text-white/80 cursor-pointer"
                  >
                    <span>{identity.name}</span>
                    <Pencil className="w-3.5 h-3.5 opacity-70" />
                  </button>
                )}
                {settings.nextRenameAt > Date.now() && <p className="text-[11px] text-white/60 mt-1">{t('dev.renameWait', { min: Math.ceil((settings.nextRenameAt - Date.now()) / 60000) })}</p>}
              </div>
            </>
          ) : (
            <div className="py-10 flex flex-col items-center space-y-3 text-white/80">
              <Loader2 className="w-7 h-7 animate-spin" />
              <p className="text-xs">{t('dev.creating')}</p>
            </div>
          )}
        </section>

        {/* Send */}
        <section className={`min-w-0 lg:col-span-3 bg-white border border-stone-200 rounded-3xl p-6 space-y-5 ${vis('send')}`}>
          <div className="flex items-center space-x-2">
            <span className="w-8 h-8 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center"><Send className="w-4 h-4" /></span>
            <h2 className="text-base font-bold text-stone-900">{t('dev.sendTitle')}</h2>
          </div>

          <div>
            <label htmlFor="target-id" className="text-xs font-bold text-stone-700">{t('dev.receiverId')}</label>
            <div className="mt-1.5 flex items-center gap-3">
              <input
                id="target-id"
                value={target}
                onChange={(e) => setTarget(formatDeviceId(e.target.value))}
                placeholder="ABC-123"
                autoComplete="off"
                spellCheck={false}
                className="w-40 px-4 py-3 bg-stone-50 border border-stone-200 rounded-xl font-mono text-lg font-bold tracking-widest uppercase focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-400"
              />
              <div className="text-xs min-h-[2.25rem] flex items-center">
                {lookup.loading && <span className="inline-flex items-center space-x-1.5 text-stone-500"><Loader2 className="w-3.5 h-3.5 animate-spin" /><span>{t('dev.lookingUp')}</span></span>}
                {!lookup.loading && lookup.error && <span className="text-red-600">{lookup.error}</span>}
                {!lookup.loading && isSelf && <span className="text-amber-700 font-semibold">{t('dev.isSelf')}</span>}
                {!lookup.loading && !isSelf && lookup.result && !lookup.result.exists && <span className="text-red-600 font-semibold">{t('dev.noDevice')}</span>}
                {!lookup.loading && !isSelf && lookup.result?.exists && (
                  <span className="space-y-0.5">
                    <span className="block font-bold text-stone-900">{lookup.result.name}</span>
                    {lookup.result.online ? (
                      <span className="inline-flex items-center space-x-1 text-emerald-700 font-semibold"><Zap className="w-3 h-3" /><span>{t('dev.online')}</span></span>
                    ) : (
                      <span className="inline-flex items-center space-x-1 text-stone-500 font-semibold"><Inbox className="w-3 h-3" /><span>{t('dev.offline')}</span></span>
                    )}
                    {!lookup.result.online && (
                      lookup.result.pubKey ? (
                        <span className="flex items-center space-x-1 text-emerald-700 font-semibold"><Lock className="w-3 h-3" /><span>{t('enc.willEncrypt')}</span></span>
                      ) : (
                        <span className="flex items-center space-x-1 text-amber-700 font-semibold"><AlertTriangle className="w-3 h-3" /><span>{t('enc.noKey')}</span></span>
                      )
                    )}
                  </span>
                )}
              </div>
            </div>
          </div>

          {recents.length > 0 && (
            <div className="flex flex-wrap gap-2" aria-label={t('dev.recent')}>
              {recents.map((r) => {
                const active = formatDeviceId(target) === r.id;
                return (
                  <span key={r.id} className={`inline-flex items-center rounded-full border text-xs font-semibold overflow-hidden ${active ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-stone-200 text-stone-700'}`}>
                    <button
                      type="button"
                      onClick={() => {
                        if (files.length > 0) autoSend.current = true;
                        setTarget(r.id);
                      }}
                      className="pl-3 pr-2 py-1.5 cursor-pointer"
                    >
                      {r.name} <span className={`font-mono text-[10px] ml-1 ${active ? 'text-white/70' : 'text-stone-400'}`}>{r.id}</span>
                    </button>
                    <button type="button" onClick={() => { toggleFavorite(r.id); setRecents(getRecentDevices()); }} aria-label={r.favorite ? t('dev.unstar', { name: r.name }) : t('dev.star', { name: r.name })} className="px-1.5 py-1.5 cursor-pointer">
                      <Star className={`w-3.5 h-3.5 ${r.favorite ? 'fill-amber-400 text-amber-500' : active ? 'text-white/60' : 'text-stone-300'}`} />
                    </button>
                    <button type="button" onClick={() => { forgetDevice(r.id); setRecents(getRecentDevices()); }} aria-label={t('dev.forget', { name: r.name })} className={`pr-2 py-1.5 cursor-pointer ${active ? 'text-white/60' : 'text-stone-300 hover:text-stone-600'}`}>
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                );
              })}
            </div>
          )}

          {/* Drop zone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              addFiles(e.dataTransfer.files);
            }}
            onClick={() => fileInput.current?.click()}
            className={`rounded-2xl border-2 border-dashed px-4 py-8 text-center cursor-pointer transition-colors ${dragging ? 'border-indigo-400 bg-indigo-50' : 'border-stone-300 hover:border-indigo-300 hover:bg-stone-50'}`}
          >
            <UploadCloud className="w-7 h-7 mx-auto text-stone-400" />
            <p className="text-sm font-semibold text-stone-700 mt-2">{t('dev.drop')}</p>
            <p className="text-[11px] text-stone-400 mt-1">{t('dev.limitNote', { mb: Math.round(config.maxServerFileBytes / 1048576) })}</p>
            <input ref={fileInput} type="file" multiple className="hidden" onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
          </div>

          {files.length > 0 && (
            <ul className="space-y-2">
              {files.map((f, i) => (
                <li key={`${f.name}-${i}`} className="flex items-center justify-between gap-3 px-3 py-2 bg-stone-50 border border-stone-200 rounded-xl text-xs">
                  <span className="flex items-center space-x-2 min-w-0"><FileText className="w-4 h-4 text-stone-400 shrink-0" /><span className="truncate font-medium text-stone-800">{f.name}</span></span>
                  <span className="flex items-center space-x-3 shrink-0">
                    <span className="font-mono text-stone-400">{formatBytes(f.size)}</span>
                    <button type="button" onClick={() => setFiles((p) => p.filter((_, j) => j !== i))} aria-label={t('dev.removeFile', { name: f.name })} className="text-stone-400 hover:text-red-600 cursor-pointer"><X className="w-4 h-4" /></button>
                  </span>
                </li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <button type="button" onClick={() => folderInput.current?.click()} disabled={zipping} className="inline-flex items-center space-x-1.5 text-xs font-semibold text-indigo-600 hover:text-indigo-800 cursor-pointer disabled:opacity-50">
              {zipping ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FolderUp className="w-3.5 h-3.5" />}
              <span>{zipping ? t('dev.zipping') : t('dev.sendFolder')}</span>
            </button>
            <input
              ref={folderInput}
              type="file"
              multiple
              className="hidden"
              {...({ webkitdirectory: '', directory: '' } as any)}
              onChange={(e) => { void addFolder(e.target.files); e.target.value = ''; }}
            />
          </div>

          <div>
            <button type="button" onClick={() => setNoteOpen((o) => !o)} className="inline-flex items-center space-x-1.5 text-xs font-semibold text-indigo-600 hover:text-indigo-800 cursor-pointer">
              <StickyNote className="w-3.5 h-3.5" />
              <span>{noteOpen ? t('dev.noteHide') : t('dev.noteShow')}</span>
            </button>
            {noteOpen && (
              <div className="mt-2 space-y-2">
                <textarea
                  value={noteText}
                  onChange={(e) => setNoteText(e.target.value)}
                  rows={3}
                  maxLength={5000}
                  placeholder={t('dev.notePlaceholder')}
                  className="w-full px-3 py-2.5 bg-stone-50 border border-stone-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-400 resize-y"
                />
                <button type="button" onClick={sendNote} disabled={!noteText.trim()} className="px-3.5 py-2 bg-stone-900 hover:bg-stone-800 text-white rounded-lg text-xs font-bold cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed">
                  {isCompleteDeviceId(target) ? t('dev.sendNote') : t('dev.addNote')}
                </button>
                <p className="text-[11px] text-stone-400">{t('dev.noteHint')}</p>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={doSend}
            disabled={!canSend}
            className="w-full inline-flex items-center justify-center space-x-2 px-4 py-3 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-sm font-bold shadow-md shadow-indigo-500/20 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed disabled:shadow-none"
          >
            {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            <span>{sending ? t('dev.starting') : files.length > 1 ? t('dev.sendMany', { n: files.length }) : t('dev.sendOne')}</span>
          </button>
          {identity && connection !== 'online' && <p className="text-[11px] text-amber-700 text-center">{t('dev.reconnecting')}</p>}
          {!identity && <p className="text-[11px] text-amber-700 text-center">{t('dev.waitingId')}</p>}
          {isCompleteDeviceId(target) && !lookup.loading && lookup.result && !lookup.result.exists && <p className="text-[11px] text-red-600 text-center">{t('dev.noDeviceFound')}</p>}

          {hasWork && (
            <div className="space-y-2 pt-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold text-stone-700">{t('dev.transfers')}</h3>
                <button type="button" onClick={dev.clearFinishedSends} className="text-[11px] font-semibold text-stone-400 hover:text-stone-700 cursor-pointer">{t('dev.clearFinished')}</button>
              </div>
              {dev.sends.map((j) => <SendRow key={j.id} job={j} onCancel={() => dev.cancelSend(j.id)} />)}
            </div>
          )}
        </section>
      </div>

      {/* Received directly */}
      {dev.received.length > 0 && (
        <section className={`bg-white border border-emerald-200 rounded-3xl p-6 space-y-3 ${vis('inbox')}`}>
          <div className="flex items-center space-x-2">
            <span className="w-8 h-8 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center"><Zap className="w-4 h-4" /></span>
            <h2 className="text-base font-bold text-stone-900">{t('dev.receivedDirect')}</h2>
          </div>
          <p className="text-[11px] text-stone-500">{t('dev.receivedHint')}</p>
          <ul className="space-y-2">
            {dev.received.map((f) => (
              <li key={f.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 bg-emerald-50/50 border border-emerald-100 rounded-2xl">
                <div className="min-w-0">
                  <p className="text-sm font-bold text-stone-900 truncate">{f.name}</p>
                  <p className="text-[11px] text-stone-500">{t('dev.from', { name: f.fromName })} • {formatBytes(f.size)}</p>
                </div>
                <div className="flex items-center gap-2">
                  {f.blobUrl && canPreview(f.type) && (
                    <a href={f.blobUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center space-x-1.5 px-3 py-1.5 bg-white border border-stone-300 hover:bg-stone-50 text-stone-700 rounded-lg text-xs font-bold">
                      <ExternalLink className="w-3.5 h-3.5" /><span>{t('common.open')}</span>
                    </a>
                  )}
                  {f.savedToDisk ? (
                    <span className="inline-flex items-center space-x-1.5 text-xs font-semibold text-emerald-700"><CheckCircle2 className="w-4 h-4" /><span>{t('dev.savedDisk')}</span></span>
                  ) : (
                    <a href={f.blobUrl} download={f.name} className="inline-flex items-center space-x-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold">
                      <Download className="w-3.5 h-3.5" /><span>{t('common.save')}</span>
                    </a>
                  )}
                  <button type="button" onClick={() => dev.dismissReceived(f.id)} aria-label={t('common.dismiss')} className="p-1.5 text-stone-400 hover:text-stone-700 rounded-lg hover:bg-white cursor-pointer"><X className="w-4 h-4" /></button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Inbox */}
      <section className={`bg-white border border-stone-200 rounded-3xl p-6 space-y-4 ${vis('inbox')}`}>
        <div className="flex items-center justify-between">
          <div className="flex items-center space-x-2">
            <span className="w-8 h-8 rounded-lg bg-violet-50 text-violet-600 flex items-center justify-center"><Inbox className="w-4 h-4" /></span>
            <h2 className="text-base font-bold text-stone-900">{t('dev.inbox')}</h2>
            {dev.pendingCount > 0 && <span className="px-2 py-0.5 rounded-full bg-pink-600 text-white text-[10px] font-bold">{t('dev.newCount', { n: dev.pendingCount })}</span>}
          </div>
          <button type="button" onClick={() => run('refresh', dev.refreshInbox)} className="inline-flex items-center space-x-1.5 text-xs font-bold text-stone-500 hover:text-stone-800 cursor-pointer">
            <RefreshCw className={`w-3.5 h-3.5 ${busy.refresh ? 'animate-spin' : ''}`} /><span>{t('common.refresh')}</span>
          </button>
        </div>

        {dev.incoming.length === 0 ? (
          <p className="text-sm text-stone-400 py-6 text-center">{t('dev.inboxEmpty')}</p>
        ) : (
          <ul className="space-y-3">
            {dev.incoming.map((tr) => (
              <InboxRow
                key={tr.id}
                t={tr}
                busy={!!busy[tr.id]}
                onAccept={(trust) => run(tr.id, () => dev.respond(tr.id, 'accept', trust))}
                onDecline={() => run(tr.id, () => dev.respond(tr.id, 'decline'), t('dev.declined'))}
                onDownload={() => run(tr.id, () => dev.downloadTransfer(tr.id))}
                onRemove={() => run(tr.id, () => dev.removeTransfer(tr.id), t('dev.removed'))}
                onBlock={() => run(tr.id, async () => { await dev.respond(tr.id, 'decline'); await dev.updateSettings({ block: tr.fromId }); }, t('dev.blockedToast', { name: tr.fromName }))}
              />
            ))}
          </ul>
        )}

        {dev.outgoing.length > 0 && (
          <div className="pt-4 border-t border-stone-100 space-y-2">
            <h3 className="text-xs font-bold text-stone-700">{t('dev.recentlySent')}</h3>
            <ul className="space-y-1.5">
              {dev.outgoing.slice(0, 8).map((tr) => (
                <li key={tr.id} className="flex items-center justify-between gap-3 text-xs text-stone-600">
                  <span className="truncate">{tr.filename} <span className="text-stone-400">→ {tr.toId}</span></span>
                  <span className="flex items-center gap-2 shrink-0">
                    {tr.enc && <LockBadge />}
                    <StatusPill status={tr.status} />
                    {tr.status === 'pending' && (
                      <button type="button" onClick={() => run(tr.id, () => dev.removeTransfer(tr.id), t('dev.cancelled'))} className="text-[11px] font-semibold text-red-600 hover:underline cursor-pointer">{t('common.cancel')}</button>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <div className={vis('connect')}>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 sm:gap-6 items-start">
          <NearbyPanel onPick={(id) => { if (files.length > 0) autoSend.current = true; setTarget(id); setTab('send'); window.scrollTo({ top: 0, behavior: 'smooth' }); }} onToast={showToast} />
          <PairPanel onToast={showToast} />
        </div>
      </div>
      <div className={vis('connect')}>
        <RoomsPanel initialCode={roomParam} onToast={showToast} />
      </div>

      {/* Activity (local log, or the opt-in 30-day server history) */}
      <section className={`bg-white border border-stone-200 rounded-3xl p-6 space-y-3 ${vis('inbox')}`}>
        <button type="button" onClick={() => setActivityOpen((o) => !o)} className="w-full flex items-center justify-between gap-3 cursor-pointer text-left">
          <span className="flex items-center space-x-2">
            <span className="w-8 h-8 rounded-lg bg-stone-100 text-stone-600 flex items-center justify-center"><History className="w-4 h-4" /></span>
            <span className="text-base font-bold text-stone-900">{t('dev.activity')}</span>
            <span className="text-xs text-stone-400">{t('dev.activityMeta', { n: shownActivity.length })}</span>
          </span>
          <span className="text-xs font-semibold text-indigo-600">{activityOpen ? t('common.hide') : t('common.show')}</span>
        </button>
        {activityOpen && (
          <div className="rounded-2xl border border-stone-200 p-3 space-y-1">
            <label className="flex items-start justify-between gap-4 cursor-pointer">
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-stone-800">{t('hist.toggle')}</span>
                <span className="block text-[11px] text-stone-500">{t('hist.hint')}</span>
              </span>
              <input type="checkbox" checked={settings.historyOptIn} onChange={(e) => void toggleHistory(e.target.checked)} className="mt-0.5 w-5 h-5 accent-indigo-600 cursor-pointer shrink-0" />
            </label>
          </div>
        )}
        {activityOpen && (shownActivity.length === 0 ? (
          <p className="text-xs text-stone-500">{t('dev.activityEmpty')}</p>
        ) : (
          <>
            <ul className="divide-y divide-stone-100">
              {shownActivity.slice(0, 50).map((a) => (
                <li key={a.id} className="py-2.5 flex items-center justify-between gap-3">
                  <span className="flex items-center gap-3 min-w-0">
                    <span className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${a.dir === 'sent' ? 'bg-indigo-50 text-indigo-600' : 'bg-emerald-50 text-emerald-600'}`}>
                      {a.dir === 'sent' ? <ArrowUpRight className="w-4 h-4" /> : <ArrowDownLeft className="w-4 h-4" />}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold text-stone-800 truncate">{a.name}</span>
                      <span className="block text-[11px] text-stone-500">
                        {a.dir === 'sent' ? t('dev.to') : t('dev.fromWord')} {a.peerName} • {formatBytes(a.size)} • {a.mode === 'direct' ? t('dev.direct') : t('dev.viaServer')} • {new Date(a.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
                        {a.enc && <Lock className="inline w-3 h-3 ml-1 text-emerald-600" aria-label={t('enc.badge')} />}
                      </span>
                    </span>
                  </span>
                  {a.dir === 'received' && a.peerId && !settings.blocked.includes(a.peerId) && (
                    <button type="button" onClick={() => run(`blk${a.id}`, () => dev.updateSettings({ block: a.peerId! }), t('dev.blockedToast', { name: a.peerName }))} className="text-[11px] font-bold text-red-600 hover:text-red-700 shrink-0 cursor-pointer">{t('dev.reportBlock')}</button>
                  )}
                </li>
              ))}
            </ul>
            <button type="button" onClick={() => { clearActivity(); if (identity && settings.historyOptIn) historyClear(identity).then(() => setServerHist([])).catch(() => {}); }} className="text-[11px] font-semibold text-stone-400 hover:text-stone-700 cursor-pointer">{t('dev.clearActivity')}</button>
          </>
        ))}
      </section>

      <section className={`bg-white border border-stone-200 rounded-3xl p-6 space-y-5 ${vis('settings')}`}>
        <div className="flex items-center space-x-2">
          <span className="w-8 h-8 rounded-lg bg-stone-100 text-stone-600 flex items-center justify-center"><ShieldCheck className="w-4 h-4" /></span>
          <h2 className="text-base font-bold text-stone-900">{t('dev.privacy')}</h2>
        </div>

        <label className="flex items-start justify-between gap-4 cursor-pointer">
          <span>
            <span className="block text-sm font-bold text-stone-800">{t('dev.allowAnyone')}</span>
            <span className="block text-xs text-stone-500 mt-0.5">{t('dev.allowAnyoneHint')}</span>
          </span>
          <input
            type="checkbox"
            checked={settings.allowAnyone}
            onChange={(e) => run('allow', () => dev.updateSettings({ allowAnyone: e.target.checked }))}
            className="mt-1 w-5 h-5 accent-indigo-600 cursor-pointer shrink-0"
          />
        </label>

        <div className="pt-4 border-t border-stone-100 space-y-3">
          <p className="text-sm font-bold text-stone-800">{t('dev.alerts')}</p>
          <label className="flex items-center justify-between gap-4 text-sm text-stone-700 cursor-pointer">
            <span>{t('dev.sound')}</span>
            <input type="checkbox" checked={alertPrefs.sound} onChange={(e) => setAlertPrefsState(setAlertPrefs({ sound: e.target.checked }))} className="w-5 h-5 accent-indigo-600 cursor-pointer" />
          </label>
          <label className="flex items-center justify-between gap-4 text-sm text-stone-700 cursor-pointer">
            <span>{t('dev.vibrate')}</span>
            <input type="checkbox" checked={alertPrefs.vibrate} onChange={(e) => setAlertPrefsState(setAlertPrefs({ vibrate: e.target.checked }))} className="w-5 h-5 accent-indigo-600 cursor-pointer" />
          </label>
          <div className="flex items-center justify-between gap-4 text-sm text-stone-700">
            <span>{t('dev.notif')}</span>
            {notifState === 'granted' ? (
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <Bell className="w-4 h-4 text-emerald-600" />
                <input type="checkbox" checked={alertPrefs.notify} onChange={(e) => setAlertPrefsState(setAlertPrefs({ notify: e.target.checked }))} className="w-5 h-5 accent-indigo-600 cursor-pointer" />
              </label>
            ) : notifState === 'denied' ? (
              <span className="inline-flex items-center gap-1.5 text-xs text-stone-500"><BellOff className="w-4 h-4" />{t('dev.notifBlocked')}</span>
            ) : notifState === 'unsupported' ? (
              <span className="text-xs text-stone-500">{t('dev.notifUnsupported')}</span>
            ) : (
              <button type="button" onClick={async () => setNotifState(await enableNotifications())} className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold cursor-pointer">{t('dev.turnOn')}</button>
            )}
          </div>
          {dev.config.push && pushSupported() && (
            <label className="flex items-center justify-between gap-4 text-sm text-stone-700 cursor-pointer">
              <span>{t('dev.push')}<span className="block text-xs text-stone-500">{t('dev.pushHint')}</span></span>
              <input type="checkbox" checked={pushOn} onChange={(e) => void togglePush(e.target.checked)} className="w-5 h-5 shrink-0 accent-indigo-600 cursor-pointer" />
            </label>
          )}
        </div>

        <RulesPanel rules={settings.rules} onChange={(patch) => run('rules', () => dev.updateSettings({ rules: patch }))} />

        <DeviceList title={t('dev.trusted')} empty={t('dev.trustedEmpty')} ids={settings.trusted} names={settings.peers} actionLabel={t('common.remove')} onAction={(id) => run(`u${id}`, () => dev.updateSettings({ untrust: id }))} />
        <DeviceList title={t('dev.blockedList')} empty={t('dev.blockedEmpty')} ids={settings.blocked} names={settings.peers} actionLabel={t('dev.unblock')} onAction={(id) => run(`b${id}`, () => dev.updateSettings({ unblock: id }))} />

        <div className="pt-4 border-t border-stone-100 flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-bold text-stone-800">{t('dev.regenTitle')}</p>
            <p className="text-xs text-stone-500">{t('dev.regenHint')}</p>
          </div>
          {confirmRotate ? (
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => setConfirmRotate(false)} className="px-3 py-2 bg-white border border-stone-300 rounded-xl text-xs font-bold text-stone-700 cursor-pointer">{t('common.cancel')}</button>
              <button
                type="button"
                onClick={() => { setConfirmRotate(false); run('rotate', dev.rotateId, t('dev.rotated')); }}
                className="px-3 py-2 bg-red-600 hover:bg-red-700 text-white rounded-xl text-xs font-bold cursor-pointer"
              >
                {t('dev.regenYes')}
              </button>
            </div>
          ) : (
            <button type="button" onClick={() => setConfirmRotate(true)} className="px-3 py-2 bg-white border border-stone-300 hover:border-red-300 hover:text-red-600 rounded-xl text-xs font-bold text-stone-700 cursor-pointer">{t('dev.regenBtn')}</button>
          )}
        </div>
      </section>

      <div className={vis('connect')}>
        <MyDevicesPanel onToast={showToast} />
      </div>

      {toast && (
        <div role="status" className={`fixed bottom-24 md:bottom-6 left-1/2 -translate-x-1/2 z-[60] max-w-[92vw] px-4 py-3 rounded-xl text-sm font-semibold shadow-xl flex items-center space-x-2 ${toast.type === 'ok' ? 'bg-stone-900 text-white' : 'bg-red-600 text-white'}`}>
          {toast.type === 'ok' ? <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          <span>{toast.text}</span>
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------

const StatusPill: React.FC<{ status: string }> = ({ status }) => {
  const t = useT();
  const map: Record<string, string> = {
    pending: 'bg-amber-50 text-amber-700 border-amber-200',
    accepted: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    downloaded: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    declined: 'bg-red-50 text-red-700 border-red-200',
    removed: 'bg-stone-100 text-stone-600 border-stone-200',
    cancelled: 'bg-stone-100 text-stone-600 border-stone-200',
    expired: 'bg-stone-100 text-stone-600 border-stone-200',
  };
  const label: Record<string, string> = { pending: t('st.pending'), accepted: t('st.accepted'), downloaded: t('st.downloaded'), declined: t('st.declined'), removed: t('st.removed'), cancelled: t('st.cancelled'), expired: t('st.expired') };
  return <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md border ${map[status] || map.removed}`}>{label[status] || status}</span>;
};

const SendRow: React.FC<{ job: SendJob; onCancel: () => void }> = ({ job, onCancel }) => {
  const t = useT();
  const statusText: Record<SendJob['status'], string> = {
    queued: t('send.queued'),
    waiting: t('send.waiting'),
    connecting: t('send.connecting'),
    sending: job.mode === 'direct' ? t('send.sendingDirect') : job.encrypted ? t('send.encrypting') : t('send.uploading'),
    done: job.mode === 'direct' ? t('send.sentDirect') : t('send.delivered'),
    error: job.error || t('send.failed'),
    declined: job.error || t('send.declined'),
  };
  const failed = job.status === 'error' || job.status === 'declined';
  if (failed) {
    const raw = job.error || '';
    const msg = /interrupted|network|failed to fetch|timed out|timeout/i.test(raw) ? t('send.netHint') : raw || t('send.failed');
    return (
      <div className="px-4 py-3 bg-red-50 border border-red-200 rounded-2xl">
        <div className="flex items-start gap-3">
          <span className="w-8 h-8 rounded-xl bg-red-100 text-red-600 flex items-center justify-center shrink-0"><AlertTriangle className="w-4 h-4" /></span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-bold text-red-700">{job.status === 'declined' ? t('send.declinedTitle') : t('send.failedTitle')}</p>
              <span className="text-[10px] font-bold uppercase tracking-wider text-red-600/80 shrink-0">{job.mode === 'direct' ? t('dev.direct') : t('dev.viaServer')}</span>
            </div>
            <p className="text-xs font-semibold text-stone-800 truncate mt-0.5">{job.fileName}{job.toName ? <span className="font-normal text-stone-500"> • {job.toName}</span> : null}</p>
            <p className="text-[11px] text-red-700 leading-relaxed mt-1 break-words">{msg}</p>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="px-4 py-3 bg-stone-50 border border-stone-200 rounded-2xl space-y-2">
      <div className="flex items-center justify-between gap-3 text-xs">
        <span className="font-bold text-stone-800 truncate">{job.fileName}</span>
        <span className="flex items-center gap-1.5 shrink-0">
          {job.mode === 'server' && job.encrypted && <LockBadge />}
          <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md border ${job.mode === 'direct' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-indigo-50 text-indigo-700 border-indigo-200'}`}>
            {job.mode === 'direct' ? t('dev.direct') : t('dev.viaServer')}
          </span>
        </span>
      </div>
      <div className="h-1.5 bg-stone-200 rounded-full overflow-hidden">
        <div className={`h-full transition-all ${failed ? 'bg-red-500' : job.status === 'done' ? 'bg-emerald-500' : 'bg-indigo-600'}`} style={{ width: `${failed ? 100 : job.progress}%` }} />
      </div>
      <p className={`text-[11px] ${failed ? 'text-red-600' : 'text-stone-500'}`}>
        {statusText[job.status]} {job.toName ? <span className="text-stone-400">• {job.toName}</span> : null}
        {(job.status === 'sending' || job.status === 'done') && <span className="text-stone-400"> • {formatBytes(job.size)}</span>}
        {job.status === 'sending' && job.speed ? (
          <span className="text-stone-400"> • {formatBytes(job.speed)}/s{job.eta !== undefined ? ` • ${t('send.left', { time: formatEta(job.eta) })}` : ''}</span>
        ) : null}
        {(job.status === 'queued' || job.status === 'sending') && (
          <button type="button" onClick={onCancel} className="ml-2 font-bold text-red-600 hover:text-red-700 cursor-pointer">{t('common.cancel')}</button>
        )}
      </p>
      {job.notice && !failed && <p className="text-[11px] text-amber-700 font-semibold">{job.notice}</p>}
    </div>
  );
};

interface InboxRowProps {
  t: TransferInfo;
  busy: boolean;
  onAccept: (trust: boolean) => void;
  onDecline: () => void;
  onDownload: () => void;
  onRemove: () => void;
  onBlock: () => void;
}

const InboxRow: React.FC<InboxRowProps> = ({ t: tr, busy, onAccept, onDecline, onDownload, onRemove, onBlock }) => {
  const t = useT();
  const [trust, setTrust] = useState(false);
  return (
    <li className={`rounded-2xl border p-4 space-y-3 ${tr.status === 'pending' ? 'border-amber-200 bg-amber-50/40' : 'border-stone-200 bg-white'}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-bold text-stone-900 truncate">{tr.filename}</p>
          <p className="text-xs text-stone-500 mt-0.5">
            {t('dev.fromWord')} <strong className="text-stone-700">{tr.fromName}</strong> <span className="font-mono text-stone-400">({tr.fromId})</span> • {formatBytes(tr.size)}
            {tr.isFolder && tr.totalFiles ? ` • ${t('inbox.files', { n: tr.totalFiles })}` : ''} • {formatDate(tr.createdAt)}
          </p>
          {tr.note && <p className="text-xs text-stone-600 mt-1 italic">“{tr.note}”</p>}
        </div>
        <div className="flex items-center gap-2">
          {tr.enc && <LockBadge />}
          <StatusPill status={tr.status} />
          <span className="inline-flex items-center space-x-1 text-[11px] text-stone-400"><Clock className="w-3 h-3" /><span>{formatTimeRemaining(tr.expiresAt)}</span></span>
        </div>
      </div>

      {tr.lookalike && <LookalikeBadge name={tr.lookalike.name} blocked={tr.lookalike.blocked} />}
      {!tr.enc && tr.status === 'pending' && (
        <p className="text-[11px] text-stone-400 flex items-center space-x-1"><AlertTriangle className="w-3 h-3" /><span>{t('enc.notEncrypted')}</span></p>
      )}
      {tr.flagged && (
        <div className="flex items-center space-x-2 text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{tr.scan === 'suspicious' || tr.scan === 'malicious' ? t('inbox.scanFlag') : t('inbox.flagged')}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        {tr.status === 'pending' ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" disabled={busy} onClick={() => onAccept(trust)} className="inline-flex items-center space-x-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold cursor-pointer disabled:opacity-50">
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}<span>{t('common.accept')}</span>
              </button>
              <button type="button" disabled={busy} onClick={onDecline} className="px-3 py-1.5 bg-white border border-stone-300 hover:bg-stone-50 text-stone-700 rounded-lg text-xs font-bold cursor-pointer disabled:opacity-50">{t('common.decline')}</button>
              <label className="inline-flex items-center space-x-1.5 text-[11px] text-stone-500 cursor-pointer">
                <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} className="w-3.5 h-3.5 accent-indigo-600" />
                <span>{t('inbox.always')}</span>
              </label>
            </div>
            <button type="button" disabled={busy} onClick={onBlock} className="inline-flex items-center space-x-1 text-[11px] font-semibold text-red-600 hover:underline cursor-pointer disabled:opacity-50">
              <Ban className="w-3 h-3" /><span>{t('inbox.block')}</span>
            </button>
          </>
        ) : (
          <>
            <button type="button" disabled={busy} onClick={onDownload} className="inline-flex items-center space-x-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold cursor-pointer disabled:opacity-50">
              <Download className="w-3.5 h-3.5" /><span>{tr.status === 'downloaded' ? t('inbox.again') : t('common.download')}</span>
            </button>
            <button type="button" disabled={busy} onClick={onRemove} className="inline-flex items-center space-x-1.5 px-3 py-1.5 text-xs font-semibold text-red-600 hover:bg-red-50 rounded-lg cursor-pointer disabled:opacity-50">
              <Trash2 className="w-3.5 h-3.5" /><span>{t('common.delete')}</span>
            </button>
          </>
        )}
      </div>
    </li>
  );
};

const DeviceList: React.FC<{ title: string; empty: string; ids: string[]; names?: Record<string, string>; actionLabel: string; onAction: (id: string) => void }> = ({ title, empty, ids, names, actionLabel, onAction }) => (
  <div>
    <p className="text-xs font-bold text-stone-700 mb-2">{title}</p>
    {ids.length === 0 ? (
      <p className="text-xs text-stone-400">{empty}</p>
    ) : (
      <ul className="flex flex-wrap gap-2">
        {ids.map((id) => (
          <li key={id} className="inline-flex items-center space-x-2 px-3 py-1.5 bg-stone-100 border border-stone-200 rounded-full text-xs">
            {names?.[id] && <span className="font-semibold text-stone-700 max-w-[10rem] truncate">{names[id]}</span>}
            <span className={`font-mono ${names?.[id] ? 'text-stone-400' : 'font-bold text-stone-700'}`}>{id}</span>
            <button type="button" onClick={() => onAction(id)} className="text-stone-400 hover:text-red-600 font-semibold cursor-pointer">{actionLabel}</button>
          </li>
        ))}
      </ul>
    )}
  </div>
);
