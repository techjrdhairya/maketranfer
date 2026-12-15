import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  DoorOpen,
  Download,
  KeyRound,
  Link2,
  Loader2,
  LogOut,
  Lock,
  Pencil,
  Radar,
  RefreshCw,
  Send,
  Trash2,
  UploadCloud,
  Users,
  X,
} from 'lucide-react';
import { useDevices } from '../context/DeviceContext';
import { useAuth } from '../context/AuthContext';
import { useT } from '../i18n';
import { uploadFile, removeMyUpload } from '../lib/api';
import { formatBytes } from '../lib/format';
import { navigateToSignIn } from '../lib/nav';
import {
  LinkedDevice,
  NearbyDevice,
  ReceiveRules,
  RoomState,
  accountDevices,
  accountLink,
  accountRename,
  accountRevoke,
  accountUnlink,
  createPairCode,
  nearbyBeat,
  nearbyList,
  putToUrl,
  r2Complete,
  r2Init,
  redeemPairCode,
  roomAdd,
  roomClose,
  roomCreate,
  roomFileUrl,
  roomJoin,
  roomLeave,
  roomRemoveFile,
  roomShortLink,
  roomState,
  roomsMine,
} from '../lib/devices';

type Toast = (type: 'ok' | 'err', text: string) => void;
const card = 'bg-white border border-stone-200 rounded-3xl p-5 sm:p-6 space-y-4';
const inputCls = 'px-3 py-2.5 bg-stone-50 border border-stone-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-400';
const btnPrimary = 'inline-flex items-center justify-center space-x-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed';
const btnGhost = 'inline-flex items-center justify-center space-x-1.5 px-3 py-2 bg-white border border-stone-300 hover:bg-stone-50 text-stone-700 rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50';

const SectionTitle: React.FC<{ icon: React.ElementType; tint: string; title: string; hint?: string }> = ({ icon: Icon, tint, title, hint }) => (
  <div>
    <div className="flex items-center space-x-2">
      <span className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${tint}`}><Icon className="w-4 h-4" /></span>
      <h2 className="text-base font-bold text-stone-900">{title}</h2>
    </div>
    {hint && <p className="text-xs text-stone-500 mt-2">{hint}</p>}
  </div>
);

// ---------- small badges used in several places ----------
export const LockBadge: React.FC<{ className?: string }> = ({ className = '' }) => {
  const t = useT();
  return (
    <span title={t('enc.tip')} className={`inline-flex items-center space-x-1 text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md border bg-emerald-50 text-emerald-700 border-emerald-200 ${className}`}>
      <Lock className="w-3 h-3" />
      <span>{t('enc.badge')}</span>
    </span>
  );
};

export const LookalikeBadge: React.FC<{ name: string; blocked?: boolean; className?: string }> = ({ name, blocked, className = '' }) => {
  const t = useT();
  return (
    <span role="alert" className={`inline-flex items-start space-x-1.5 text-[11px] font-bold px-2.5 py-1.5 rounded-lg border bg-amber-50 text-amber-800 border-amber-300 ${className}`}>
      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
      <span className="min-w-0 break-words">{blocked ? t('lookalike.blocked', { name }) : t('lookalike.badge', { name })}</span>
    </span>
  );
};

// ---------- receiving rules ----------
export const RulesPanel: React.FC<{ rules: ReceiveRules; onChange: (patch: Partial<ReceiveRules>) => Promise<void> }> = ({ rules, onChange }) => {
  const t = useT();
  const [cap, setCap] = useState(String(rules.dailyCapMB || ''));
  useEffect(() => setCap(String(rules.dailyCapMB || '')), [rules.dailyCapMB]);
  const row = (k: 'images' | 'documents' | 'archives' | 'executables' | 'other', label: string, hint?: string) => (
    <label key={k} className="flex items-start justify-between gap-4 cursor-pointer">
      <span className="min-w-0">
        <span className="block text-sm text-stone-800 font-semibold">{label}</span>
        {hint && <span className="block text-[11px] text-stone-500">{hint}</span>}
      </span>
      <input type="checkbox" checked={rules[k]} onChange={(e) => void onChange({ [k]: e.target.checked })} className="mt-0.5 w-5 h-5 accent-indigo-600 cursor-pointer shrink-0" />
    </label>
  );
  const saveCap = () => {
    const n = Math.max(0, Math.min(100000, Math.round(Number(cap) || 0)));
    setCap(String(n || ''));
    if (n !== rules.dailyCapMB) void onChange({ dailyCapMB: n });
  };
  return (
    <div className="pt-4 border-t border-stone-100 space-y-3">
      <div>
        <p className="text-sm font-bold text-stone-800">{t('rules.title')}</p>
        <p className="text-xs text-stone-500 mt-0.5">{t('rules.hint')}</p>
      </div>
      <div className="space-y-2.5">
        {row('images', t('rules.images'))}
        {row('documents', t('rules.documents'))}
        {row('archives', t('rules.archives'))}
        {row('other', t('rules.other'))}
        {row('executables', t('rules.executables'), t('rules.executablesHint'))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label htmlFor="daily-cap" className="min-w-0">
          <span className="block text-sm text-stone-800 font-semibold">{t('rules.cap')}</span>
          <span className="block text-[11px] text-stone-500">{t('rules.capHint')}</span>
        </label>
        <span className="inline-flex items-center gap-2">
          <input
            id="daily-cap"
            inputMode="numeric"
            value={cap}
            placeholder="0"
            onChange={(e) => setCap(e.target.value.replace(/\D/g, '').slice(0, 6))}
            onBlur={saveCap}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            className={`${inputCls} w-24 text-right font-mono`}
          />
          <span className="text-xs text-stone-500">MB</span>
        </span>
      </div>
    </div>
  );
};

// ---------- pairing ----------
export const PairPanel: React.FC<{ onToast: Toast }> = ({ onToast }) => {
  const t = useT();
  const dev = useDevices();
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [left, setLeft] = useState(0);
  const [entry, setEntry] = useState('');
  const [busy, setBusy] = useState<'create' | 'redeem' | null>(null);

  useEffect(() => {
    if (!code) return;
    const tick = () => {
      const s = Math.max(0, Math.round((code.expiresAt - Date.now()) / 1000));
      setLeft(s);
      if (s === 0) setCode(null);
    };
    tick();
    const i = setInterval(tick, 1000);
    return () => clearInterval(i);
  }, [code]);

  const create = async () => {
    if (!dev.identity) return;
    setBusy('create');
    try {
      setCode(await createPairCode(dev.identity));
    } catch (e: any) {
      onToast('err', e?.message || t('common.error'));
    } finally {
      setBusy(null);
    }
  };
  const redeem = async () => {
    if (!dev.identity || entry.length !== 6) return;
    setBusy('redeem');
    try {
      const r = await redeemPairCode(dev.identity, entry);
      setEntry('');
      onToast('ok', t('pair.done', { name: r.peer.name }));
      void dev.refreshInbox();
    } catch (e: any) {
      onToast('err', e?.message || t('common.error'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className={card}>
      <SectionTitle icon={KeyRound} tint="bg-pink-50 text-pink-600" title={t('pair.title')} hint={t('pair.hint')} />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="rounded-2xl border border-stone-200 p-4 space-y-3">
          <p className="text-xs font-bold text-stone-700">{t('pair.show')}</p>
          {code ? (
            <div className="space-y-1">
              <p className="text-3xl font-black font-mono tracking-[0.25em] text-stone-900 select-all">{code.code.slice(0, 3)} {code.code.slice(3)}</p>
              <p className="text-[11px] text-stone-500">{t('pair.expires', { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` })}</p>
            </div>
          ) : (
            <button type="button" onClick={create} disabled={!dev.identity || busy === 'create'} className={btnPrimary}>
              {busy === 'create' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <KeyRound className="w-3.5 h-3.5" />}
              <span>{t('pair.create')}</span>
            </button>
          )}
        </div>
        <div className="rounded-2xl border border-stone-200 p-4 space-y-3">
          <label htmlFor="pair-code" className="block text-xs font-bold text-stone-700">{t('pair.enter')}</label>
          <div className="flex items-center gap-2">
            <input
              id="pair-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={entry}
              placeholder="000000"
              onChange={(e) => setEntry(e.target.value.replace(/\D/g, '').slice(0, 6))}
              onKeyDown={(e) => e.key === 'Enter' && void redeem()}
              className={`${inputCls} w-32 font-mono text-lg tracking-widest`}
            />
            <button type="button" onClick={redeem} disabled={entry.length !== 6 || busy === 'redeem'} className={btnPrimary}>
              {busy === 'redeem' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
              <span>{t('pair.go')}</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
};

// ---------- nearby (opt-in) ----------
const NEARBY_KEY = 'maketransfer_nearby';
export const NearbyPanel: React.FC<{ onPick: (id: string) => void; onToast: Toast }> = ({ onPick, onToast }) => {
  const t = useT();
  const { identity } = useDevices();
  const [on, setOn] = useState<boolean>(() => {
    try { return localStorage.getItem(NEARBY_KEY) === '1'; } catch { return false; }
  });
  const [list, setList] = useState<NearbyDevice[]>([]);
  const [loading, setLoading] = useState(false);
  const idRef = useRef(identity);
  idRef.current = identity;

  const load = useCallback(async () => {
    const id = idRef.current;
    if (!id) return;
    try {
      const r = await nearbyList(id);
      setList(r.enabled ? r.devices : []);
    } catch {
      /* keep the previous list */
    }
  }, []);

  // Heartbeat every 4 minutes while this page is open (the server forgets us after 10 minutes without one)
  useEffect(() => {
    if (!on || !identity) return;
    let stop = false;
    const beat = async () => {
      try {
        await nearbyBeat(identity, true);
        if (!stop) await load();
      } catch (e: any) {
        if (!stop) onToast('err', e?.message || t('common.error'));
      }
    };
    void beat();
    const i = setInterval(beat, 4 * 60 * 1000);
    return () => {
      stop = true;
      clearInterval(i);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, identity?.deviceId]);

  // The server pushes "nearby-update" over the live connection: no polling
  useEffect(() => {
    if (!on) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const h = (e: Event) => {
      if ((e as CustomEvent).detail?.name !== 'nearby-update') return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void load(), 400);
    };
    window.addEventListener('mt:event', h);
    return () => {
      window.removeEventListener('mt:event', h);
      if (timer) clearTimeout(timer);
    };
  }, [on, load]);

  const toggle = async (next: boolean) => {
    setOn(next);
    try { localStorage.setItem(NEARBY_KEY, next ? '1' : '0'); } catch {}
    if (!next) {
      setList([]);
      if (identity) {
        setLoading(true);
        await nearbyBeat(identity, false).catch(() => {});
        setLoading(false);
      }
    }
  };

  return (
    <section className={card}>
      <SectionTitle icon={Radar} tint="bg-sky-50 text-sky-600" title={t('near.title')} hint={t('near.hint')} />
      <label className="flex items-center justify-between gap-4 cursor-pointer">
        <span className="text-sm font-semibold text-stone-800">{t('near.toggle')}</span>
        <input type="checkbox" checked={on} disabled={loading} onChange={(e) => void toggle(e.target.checked)} className="w-5 h-5 accent-indigo-600 cursor-pointer shrink-0" />
      </label>
      {on && (
        list.length === 0 ? (
          <p className="text-xs text-stone-500">{t('near.empty')}</p>
        ) : (
          <ul className="space-y-2">
            {list.map((d) => (
              <li key={d.deviceId} className="flex items-center justify-between gap-3 px-3 py-2.5 bg-stone-50 border border-stone-200 rounded-xl">
                <span className="min-w-0">
                  <span className="block text-sm font-bold text-stone-900 truncate">{d.name}</span>
                  <span className="flex items-center gap-1.5 text-[11px] text-stone-500">
                    <span className={`w-1.5 h-1.5 rounded-full ${d.online ? 'bg-emerald-500' : 'bg-stone-300'}`} />
                    <span className="font-mono">{d.deviceId}</span>
                  </span>
                </span>
                <button type="button" onClick={() => onPick(d.deviceId)} className={btnPrimary}>
                  <Send className="w-3.5 h-3.5" /><span>{t('near.send')}</span>
                </button>
              </li>
            ))}
          </ul>
        )
      )}
    </section>
  );
};

// ---------- rooms ----------
export const RoomsPanel: React.FC<{ initialCode?: string | null; onToast: Toast }> = ({ initialCode, onToast }) => {
  const t = useT();
  const dev = useDevices();
  const { identity, config } = dev;
  const [mine, setMine] = useState<Array<{ code: string; isCreator: boolean; members: number; files: number }>>([]);
  const [room, setRoom] = useState<RoomState | null>(null);
  const [joinCode, setJoinCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const roomRef = useRef<RoomState | null>(null);
  roomRef.current = room;
  const joinedInitial = useRef(false);

  const err = (e: any) => onToast('err', e?.message || t('common.error'));

  const loadMine = useCallback(async () => {
    if (!identity) return;
    try { setMine((await roomsMine(identity)).rooms); } catch {}
  }, [identity]);

  useEffect(() => { void loadMine(); }, [loadMine]);

  const open = async (code: string) => {
    if (!identity) return;
    setBusy(true);
    try {
      setRoom((await roomJoin(identity, code)).room);
      void loadMine();
    } catch (e) { err(e); }
    finally { setBusy(false); }
  };

  // /room/CODE short link
  useEffect(() => {
    if (initialCode && identity && !joinedInitial.current) {
      joinedInitial.current = true;
      void open(initialCode);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialCode, identity?.deviceId]);

  // live updates (pushed by the server)
  useEffect(() => {
    const h = async (e: Event) => {
      const d = (e as CustomEvent).detail;
      const cur = roomRef.current;
      if (!identity || !cur || d?.data?.code !== cur.code) return;
      if (d.name === 'room-closed') {
        setRoom(null);
        onToast('ok', t('room.closed'));
        void loadMine();
        return;
      }
      if (d.name === 'room-update') {
        try { setRoom((await roomState(identity, cur.code)).room); } catch {}
      }
    };
    window.addEventListener('mt:event', h);
    return () => window.removeEventListener('mt:event', h);
  }, [identity, loadMine, onToast, t]);

  const create = async () => {
    if (!identity) return;
    setBusy(true);
    try {
      setRoom((await roomCreate(identity)).room);
      void loadMine();
    } catch (e) { err(e); }
    finally { setBusy(false); }
  };

  const addFiles = async (list: FileList | null) => {
    const picked = list ? Array.from(list) : [];
    if (!identity || !room || picked.length === 0) return;
    for (const f of picked) {
      if (f.size > config.maxServerFileBytes) {
        onToast('err', t('room.tooBig', { name: f.name, mb: Math.round(config.maxServerFileBytes / 1048576) }));
        continue;
      }
      setUploading(f.name);
      try {
        if (config.r2) {
          const init = await r2Init(identity, { roomCode: room.code, filename: f.name, size: f.size });
          await putToUrl(init.url, f);
          await r2Complete(identity, init.uploadId);
          setRoom((await roomState(identity, room.code)).room);
        } else {
          const up = await uploadFile(f);
          const r = await roomAdd(identity, room.code, up.document.slug, up.managementToken);
          removeMyUpload(up.document.slug);
          setRoom(r.room);
        }
      } catch (e) {
        err(e);
      }
    }
    setUploading(null);
  };

  const download = async (fileId: string) => {
    if (!room) return;
    try {
      const sid = await dev.getSid();
      const a = document.createElement('a');
      a.href = roomFileUrl(room.code, fileId, sid);
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) { err(e); }
  };

  const act = async (fn: () => Promise<any>, after?: () => void) => {
    setBusy(true);
    try { await fn(); after?.(); } catch (e) { err(e); } finally { setBusy(false); }
  };

  const link = room ? roomShortLink(room.code) : '';

  return (
    <section className={card}>
      <SectionTitle icon={Users} tint="bg-amber-50 text-amber-600" title={t('room.title')} hint={t('room.hint')} />

      {!room && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={create} disabled={!identity || busy} className={btnPrimary}>
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <DoorOpen className="w-3.5 h-3.5" />}<span>{t('room.create')}</span>
            </button>
            <span className="text-xs text-stone-400">{t('room.or')}</span>
            <input
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4))}
              onKeyDown={(e) => e.key === 'Enter' && joinCode.length === 4 && void open(joinCode)}
              placeholder="ABCD"
              aria-label={t('room.code')}
              className={`${inputCls} w-24 font-mono font-bold tracking-widest uppercase text-center`}
            />
            <button type="button" onClick={() => open(joinCode)} disabled={joinCode.length !== 4 || busy} className={btnGhost}>{t('room.join')}</button>
          </div>
          {mine.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-bold text-stone-700">{t('room.mine')}</p>
              <ul className="flex flex-wrap gap-2">
                {mine.map((r) => (
                  <li key={r.code}>
                    <button type="button" onClick={() => void open(r.code)} className="px-3 py-1.5 bg-stone-100 border border-stone-200 rounded-full text-xs font-semibold text-stone-700 hover:border-indigo-300 cursor-pointer">
                      <span className="font-mono font-bold">{r.code}</span> <span className="text-stone-400">· {t('room.counts', { m: r.members, f: r.files })}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {room && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[11px] text-stone-500">{t('room.code')}</p>
              <p className="text-3xl font-black font-mono tracking-[0.3em] text-stone-900 select-all">{room.code}</p>
              <button
                type="button"
                onClick={() => { navigator.clipboard?.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 1800); }}
                className="mt-1 inline-flex items-center space-x-1.5 text-xs font-semibold text-indigo-600 hover:text-indigo-800 cursor-pointer max-w-full"
              >
                {copied ? <Check className="w-3.5 h-3.5 shrink-0" /> : <Link2 className="w-3.5 h-3.5 shrink-0" />}
                <span className="truncate">{copied ? t('common.copied') : t('room.copyLink')}</span>
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={() => setRoom(null)} className={btnGhost}>{t('room.back')}</button>
              {room.isCreator ? (
                confirmClose ? (
                  <>
                    <button type="button" onClick={() => setConfirmClose(false)} className={btnGhost}>{t('common.cancel')}</button>
                    <button type="button" disabled={busy} onClick={() => act(() => roomClose(identity!, room.code), () => { setRoom(null); setConfirmClose(false); void loadMine(); })} className="inline-flex items-center space-x-1.5 px-3 py-2 bg-red-600 hover:bg-red-700 text-white rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50">
                      <Trash2 className="w-3.5 h-3.5" /><span>{t('room.closeYes')}</span>
                    </button>
                  </>
                ) : (
                  <button type="button" onClick={() => setConfirmClose(true)} className="px-3 py-2 bg-white border border-stone-300 hover:border-red-300 hover:text-red-600 rounded-xl text-xs font-bold text-stone-700 cursor-pointer">{t('room.close')}</button>
                )
              ) : (
                <button type="button" disabled={busy} onClick={() => act(() => roomLeave(identity!, room.code), () => { setRoom(null); void loadMine(); })} className={btnGhost}>
                  <LogOut className="w-3.5 h-3.5" /><span>{t('room.leave')}</span>
                </button>
              )}
            </div>
          </div>

          <p className="text-[11px] text-stone-500">{t('room.limits', { m: room.members.length, mm: room.maxMembers, f: room.files.length, mf: room.maxFiles })}</p>

          <div className="flex flex-wrap gap-1.5">
            {room.members.map((m) => (
              <span key={m.deviceId} className="inline-flex items-center space-x-1.5 px-2.5 py-1 bg-stone-100 border border-stone-200 rounded-full text-[11px] font-semibold text-stone-700 max-w-full">
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${m.online ? 'bg-emerald-500' : 'bg-stone-300'}`} />
                <span className="truncate">{m.name}{m.isCreator ? ` · ${t('room.owner')}` : ''}</span>
              </span>
            ))}
          </div>

          <div
            role="button"
            tabIndex={0}
            onClick={() => input.current?.click()}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && input.current?.click()}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { e.preventDefault(); void addFiles(e.dataTransfer.files); }}
            className="rounded-2xl border-2 border-dashed border-stone-300 hover:border-indigo-300 hover:bg-stone-50 px-4 py-6 text-center cursor-pointer"
          >
            {uploading ? <Loader2 className="w-6 h-6 mx-auto text-indigo-600 animate-spin" /> : <UploadCloud className="w-6 h-6 mx-auto text-stone-400" />}
            <p className="text-sm font-semibold text-stone-700 mt-1.5 truncate">{uploading ? t('room.uploading', { name: uploading }) : t('room.drop')}</p>
            <p className="text-[11px] text-stone-400 mt-0.5">{t('room.noPrograms')}</p>
            <input ref={input} type="file" multiple className="hidden" onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} />
          </div>

          {room.files.length === 0 ? (
            <p className="text-xs text-stone-400 text-center py-2">{t('room.noFiles')}</p>
          ) : (
            <ul className="space-y-2">
              {room.files.map((f) => (
                <li key={f.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 bg-stone-50 border border-stone-200 rounded-xl">
                  <span className="min-w-0">
                    <span className="block text-sm font-bold text-stone-900 truncate">{f.filename}</span>
                    <span className="block text-[11px] text-stone-500 truncate">{f.fromName} · {formatBytes(f.size)}</span>
                  </span>
                  <span className="flex items-center gap-1.5 shrink-0">
                    <button type="button" onClick={() => void download(f.id)} className={btnPrimary}><Download className="w-3.5 h-3.5" /><span>{t('common.download')}</span></button>
                    {(f.fromId === identity?.deviceId || room.isCreator) && (
                      <button type="button" aria-label={t('common.delete')} onClick={() => act(() => roomRemoveFile(identity!, room.code, f.id), async () => setRoom((await roomState(identity!, room.code)).room))} className="p-2 text-stone-400 hover:text-red-600 rounded-lg hover:bg-red-50 cursor-pointer">
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
};

// ---------- My devices (signed-in users) ----------
const ago = (ms: number, t: ReturnType<typeof useT>) => {
  const m = Math.max(1, Math.round((Date.now() - ms) / 60000));
  if (m < 60) return t('acct.minAgo', { n: m });
  const h = Math.round(m / 60);
  return h < 48 ? t('acct.hrAgo', { n: h }) : t('acct.dayAgo', { n: Math.round(h / 24) });
};

export const MyDevicesPanel: React.FC<{ onToast: Toast }> = ({ onToast }) => {
  const t = useT();
  const { user } = useAuth();
  const dev = useDevices();
  const { identity, settings } = dev;
  const [list, setList] = useState<LinkedDevice[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);

  const token = useCallback(async () => (user ? user.getIdToken() : ''), [user]);
  const err = (e: any) => onToast('err', e?.message || t('common.error'));

  const load = useCallback(async () => {
    if (!user) return;
    try { setList((await accountDevices(await token())).devices); } catch (e) { err(e); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, token]);

  useEffect(() => { if (user && settings.linked !== undefined) void load(); }, [user, settings.linked, load]);

  const run = async (key: string, fn: () => Promise<any>, ok?: string) => {
    setBusy(key);
    try {
      await fn();
      if (ok) onToast('ok', ok);
    } catch (e) { err(e); } finally { setBusy(null); }
  };

  return (
    <section className={card}>
      <SectionTitle icon={Users} tint="bg-violet-50 text-violet-600" title={t('acct.title')} hint={t('acct.hint')} />
      {!user ? (
        <button type="button" onClick={navigateToSignIn} className={btnPrimary}><span>{t('acct.signIn')}</span></button>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {settings.linked ? (
              <>
                <span className="inline-flex items-center space-x-1.5 text-xs font-semibold text-emerald-700"><Check className="w-4 h-4" /><span>{t('acct.linked')}</span></span>
                <button type="button" disabled={!!busy} onClick={() => run('unlink', async () => { await accountUnlink(identity!); await dev.refreshInbox(); await load(); }, t('acct.unlinked'))} className={btnGhost}>{t('acct.unlink')}</button>
              </>
            ) : (
              <button type="button" disabled={!identity || !!busy} onClick={() => run('link', async () => { await accountLink(identity!, await token()); await dev.refreshInbox(); await load(); }, t('acct.linkedOk'))} className={btnPrimary}>
                {busy === 'link' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />}<span>{t('acct.link')}</span>
              </button>
            )}
            <button type="button" onClick={() => void load()} aria-label={t('common.refresh')} className="p-2 text-stone-400 hover:text-stone-800 cursor-pointer"><RefreshCw className="w-4 h-4" /></button>
          </div>

          {list && list.length === 0 && <p className="text-xs text-stone-500">{t('acct.empty')}</p>}
          {list && list.length > 0 && (
            <ul className="space-y-2">
              {list.map((d) => {
                const self = d.deviceId === identity?.deviceId;
                return (
                  <li key={d.deviceId} className="px-3 py-2.5 bg-stone-50 border border-stone-200 rounded-xl space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        {editing?.id === d.deviceId ? (
                          <div className="flex items-center gap-2">
                            <input
                              autoFocus
                              value={editing.name}
                              maxLength={40}
                              onChange={(e) => setEditing({ id: d.deviceId, name: e.target.value })}
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') setEditing(null);
                                if (e.key === 'Enter') void run(`r${d.deviceId}`, async () => { await accountRename(await token(), d.deviceId, editing.name); setEditing(null); await load(); if (self) await dev.refreshInbox(); }, t('acct.renamed'));
                              }}
                              className={`${inputCls} py-1.5 min-w-0 w-44`}
                            />
                            <button type="button" onClick={() => setEditing(null)} aria-label={t('common.cancel')} className="text-stone-400 hover:text-stone-700 cursor-pointer"><X className="w-4 h-4" /></button>
                          </div>
                        ) : (
                          <p className="text-sm font-bold text-stone-900 truncate">{d.name} {self && <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-600">· {t('acct.thisDevice')}</span>}</p>
                        )}
                        <p className="flex items-center gap-1.5 text-[11px] text-stone-500">
                          <span className={`w-1.5 h-1.5 rounded-full ${d.online ? 'bg-emerald-500' : 'bg-stone-300'}`} />
                          <span className="font-mono">{d.deviceId}</span>
                          <span>· {d.online ? t('acct.online') : d.lastSeen ? t('acct.lastSeen', { when: ago(d.lastSeen, t) }) : t('acct.offline')}</span>
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button type="button" onClick={() => setEditing({ id: d.deviceId, name: d.name })} aria-label={t('acct.rename')} className="p-2 text-stone-400 hover:text-stone-800 rounded-lg hover:bg-white cursor-pointer"><Pencil className="w-4 h-4" /></button>
                        {revoking === d.deviceId ? (
                          <>
                            <button type="button" onClick={() => setRevoking(null)} className={btnGhost}>{t('common.cancel')}</button>
                            <button type="button" disabled={!!busy} onClick={() => run(`x${d.deviceId}`, async () => { await accountRevoke(await token(), d.deviceId); setRevoking(null); await load(); if (self) await dev.refreshInbox(); }, t('acct.revoked'))} className="px-3 py-2 bg-red-600 hover:bg-red-700 text-white rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50">{t('acct.revokeYes')}</button>
                          </>
                        ) : (
                          <button type="button" onClick={() => setRevoking(d.deviceId)} className="px-3 py-2 bg-white border border-stone-300 hover:border-red-300 hover:text-red-600 rounded-xl text-xs font-bold text-stone-700 cursor-pointer">{t('acct.revoke')}</button>
                        )}
                      </div>
                    </div>
                    {revoking === d.deviceId && <p className="text-[11px] text-red-600">{t('acct.revokeHint')}</p>}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
};

export { Copy as CopyIcon };
