'use client';
import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import BirthForm, { type BirthFormState } from '@/components/BirthForm';
import ShareButton from '@/components/ShareButton';
import HemingInviteButton from '@/components/HemingInviteButton';
import MyHemingInvites from '@/components/MyHemingInvites';
import AiContent from '@/components/AiContent';
import { streamAI, type AIError } from '@/lib/ai';
import { formToBirthInfo, formFromBirthInfo } from '@/lib/ziwei/share';
import { generateChart as buildChart } from '@/lib/ziwei/algorithm';
import { simpleHeming, type SimpleHeming } from '@/lib/ziwei/heming-simple';
import {
  newSessionId, touchSession, QNA_FREE_LIMIT,
  qnaCanAsk, qnaUnlocked, qnaUsed, recordQnaAsk, markQnaUnlocked,
  unlockBy, unlockByShare, isMember, refreshMember,
  openAdUnlock, confirmPendingAdUnlock, sharePanelEnabled, fetchUnlockStatus, watchUnlock,
  rollKeyOrder, type KeyOrderVariant,
} from '@/lib/unlock';
import { reportEventOnce, reportEvent } from '@/lib/events';
import { saveLastSession, loadLastSession, type LastSession } from '@/lib/ziwei/history';
import { archiveQDisplay } from '@/lib/ziwei/q-label';
import { pushShareCard, openSharePanel, openPaySheet, miniToast } from '@/lib/mini-bridge';
import type { BirthInfo, ZiweiChart } from '@/lib/ziwei/types';
import { useTheme } from '@/components/ThemeProvider';

/** 首轮综合分析的默认问（与服务端 ziweiHemingDefaultQuestion 同文案、q-label.ts
 *  前缀同源，改任何一侧都要同步）：追问回传历史时首轮 q 空缺补它——模型上下文
 *  里此前的问答才成对 */
const HEMING_DEFAULT_Q = '请综合分析我们两人的合盘：性格互补与冲突、感情互动模式、需要彼此留意的地方，并给出相处建议。';

/** 合盘一轮已完成的问答：q 空串 = 首轮综合分析（不渲染问句气泡） */
interface HemingRound { q: string; a: string }

/** 流式中的新轮：text 是增量累积的半成品，完成后转正为 HemingRound */
interface HemingStream { q: string; text: string }

/** 快捷追问五问（与邀请结果页同款，合盘语境通用） */
const QUICK_QUESTIONS = [
  '感情匹配度如何？',
  '适合合伙创业吗？',
  '两人结婚是否合适？',
  '哪方面最容易产生矛盾？',
  '财运是否互补？',
];

/** 快捷问 chips 配色（invite/InsightPanel 同款 ac 色系，2026-11-09 口径） */
const chipStyle = (analyzing: boolean): React.CSSProperties => ({
  fontSize: '12px', padding: '6px 14px',
  borderRadius: 'var(--r-pill, 999px)',
  border: '1px solid var(--ac-bdr)',
  background: 'var(--ac-bg)', color: 'var(--ac-dim)',
  cursor: analyzing ? 'not-allowed' : 'pointer',
  opacity: analyzing ? 0.5 : 1,
});

/** 锁面次位胶囊（分享解锁 / 光影解锁）同款样式：两枚除文字完全一致，随机换位
 *  比出来的才是位置的效果（docs/11 §4.1 2026-11-30 拍板；InsightPanel 同款） */
const keyPillStyle: React.CSSProperties = {
  flex: 1, padding: '10px', borderRadius: '10px',
  background: 'transparent', border: '1px solid rgba(212,168,67,0.5)',
  color: 'var(--ac)', fontSize: '12px', fontWeight: 600,
  letterSpacing: '0.08em', cursor: 'pointer',
};

export default function HemingPage() {
  const router = useRouter();
  const { theme } = useTheme();
  const isDark = theme === 'dark';

  // ─── 双方命盘状态 ─────────────────────────────────────────
  const [chartA, setChartA] = useState<ZiweiChart | null>(null);
  const [chartB, setChartB] = useState<ZiweiChart | null>(null);
  // 双方表单状态由 BirthForm onFormSave 同步到此处，统一按钮触发起盘
  const [formA, setFormA] = useState<BirthFormState | null>(null);
  const [formB, setFormB] = useState<BirthFormState | null>(null);
  // 合盘会话多轮态（2026-11-09 追问带上下文改造）：rounds 是已完成轮次，stream
  // 是流式中的新轮——旧实现单字符串 analysis 每轮被清空顶替（旧解读闪没、
  // 快捷问题/输入框整块卸载），与 solo 聊天面板的连续感差一截
  const [rounds, setRounds] = useState<HemingRound[]>([]);
  const [stream, setStream] = useState<HemingStream | null>(null);
  // 「回到上次」按钮的数据源：mounted 后再读 localStorage——渲染期读会与预渲染
  // HTML（构建期无存储数据 = 无按钮）不一致，触发 hydration 回退整树重渲
  //（web-view 有 hydrate 黑屏前科，docs/09 §8，不新增 mismatch 源）
  const [lastHeming, setLastHeming] = useState<LastSession | null>(null);
  useEffect(() => { setLastHeming(loadLastSession('heming')); }, []);

  // 当前合盘会话 id：只在起盘动作生成，与盘的生成/重建解耦（追问沿用同一 id，
  // server interpret_done/档案按它归并）；恢复通道（archive 载荷、回到上次）从
  // 带来的盘上同步——续问落库归并同一行盘
  const sessIdRef = useRef<string | null>(null);
  // 双盘对应的表单快照（JSON 串）：盘在手里时表单动没动的判定依据——未动则
  // 追问沿用现有盘不重排（档案恢复的老行无 origInput，反推表单再重排会得到
  // 另一张盘并覆盖档案行）；动过才按新表单重建（上游 #52 语义保留）
  const formsSnapshotRef = useRef<string>('');

  // 恢复通道写盘的统一入口：设双盘 + 表单 + 会话 id + 轮次 + 快照（archive
  // 恢复 / 回到上次共用一份口径）。表单态由盘面 birthInfo 反推（origInput 优先）
  // ——「重新合盘」回表单时经 initialData 预填，改哪方都行
  const applyRestored = useCallback((r: {
    chartA: ZiweiChart; chartB: ZiweiChart;
    formA?: BirthFormState | null; formB?: BirthFormState | null;
    rounds?: HemingRound[]; analysis?: string;
  }) => {
    if (!r.chartA?.palaces || !r.chartB?.palaces) return;
    setChartA(r.chartA);
    setChartB(r.chartB);
    if (r.chartA.sessionId) sessIdRef.current = r.chartA.sessionId;
    const fa = r.formA ?? (r.chartA.birthInfo ? formFromBirthInfo(r.chartA.birthInfo) : null);
    const fb = r.formB ?? (r.chartB.birthInfo ? formFromBirthInfo(r.chartB.birthInfo) : null);
    if (fa) setFormA(fa);
    if (fb) setFormB(fb);
    formsSnapshotRef.current = JSON.stringify([fa, fb]);
    setRounds(r.rounds?.length ? r.rounds : (r.analysis ? [{ q: '', a: r.analysis }] : []));
  }, []);

  // 档案「回到这张合盘继续问」恢复通道（docs/10 §5.1，2026-11-06 合盘同权）：
  // archive 页存双盘 JSON 跳来，一次性消费（读后即清）。轮次还原（2026-11-09）：
  // rounds 优先（档案恢复带全部问答），analysis 兜底（老载荷旧数据只有末轮全文）
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem('ziwei_archive_restore_heming');
      if (!raw) return;
      sessionStorage.removeItem('ziwei_archive_restore_heming');
      applyRestored(JSON.parse(raw) as Parameters<typeof applyRestored>[0]);
    } catch { /* 恢复失败走表单 */ }
  }, [applyRestored]);

  // ─── AI 合盘分析状态 ─────────────────────────────────────
  const [analyzing, setAnalyzing] = useState(false);
  const [question, setQuestion] = useState('');
  const [analysisError, setAnalysisError] = useState(false);
  // 后端未实现时（404）单独说明，而不是让用户反复重试
  const [apiMissing, setApiMissing] = useState(false);
  // 登录态缺失/过期（后端 fail-closed）：提示回小程序重新打开
  const [authExpired, setAuthExpired] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const analysisRef = useRef<HTMLDivElement>(null);

  // ── 追问墙（2026-11-11 补齐：/heming 与 invite 同接口却从未入桶，是绕开全部
  //    问答墙的第三条路）。qna_heming 分桶，key=甲盘 sessionId。计次口径
  //    （2026-12-01 产品拍板，与 solo 同一条规则）：**每段 AI 解读都计次**——首轮
  //    综合分析与追问同计（此前首轮不烧额度）。首轮无需过墙：出了解读后表单即
  //    收起，再分析只能经「重新合盘」，而它换新会话（额度必满）；墙时问句挂起
  //    不丢，任一钥匙生效自动续答 ──
  const [walled, setWalled] = useState(false);
  // 分享/光影两枚胶囊谁在左：墙每次从未出现变为出现时重掷，显示期间不变
  //（lib/unlock rollKeyOrder；初值只是占位，墙出现前不渲染胶囊）
  const [keyOrder, setKeyOrder] = useState<KeyOrderVariant>('share_first');
  const [hasPendingAsk, setHasPendingAsk] = useState(false);
  const wallRef = useRef<HTMLDivElement | null>(null);
  const pendingAskRef = useRef<string | null>(null);
  const askingRef = useRef(false);
  const walledRef = useRef(false);
  const stopWatchRef = useRef<(() => void) | null>(null);
  const resumeRef = useRef<() => void>(() => {});
  useEffect(() => { askingRef.current = analyzing; }, [analyzing]);
  useEffect(() => { walledRef.current = walled; }, [walled]);

  /** 撞墙（首轮/追问共用）：重掷胶囊左右 + 按次上报曝光 + 出墙 + 滚进视野。
   *  曝光口径（2026-11-30，同 InsightPanel）：首条 reportEventOnce first=true
   *  （每盘一条，按 session 计的分母不变），其后每次重新弹出另报一条
   *  first=false；墙已开着再撞：顺序不动、不重报 */
  const hitWall = useCallback((hKey: string) => {
    if (!walledRef.current) {
      const order = rollKeyOrder();
      setKeyOrder(order);
      const asked = qnaUsed(hKey);
      if (!reportEventOnce('qna_wall', hKey, { asked, order, first: true })) {
        reportEvent('qna_wall', hKey, { asked, order, first: false });
      }
    }
    setWalled(true);
    requestAnimationFrame(() => wallRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
  }, []);

  // 钥匙回查三通道（InviteClient 同款）：支付回来刷 member 收墙续答、广告看完
  // 确认记账续答、引导式分享点了「发送给朋友」台账命中续答
  useEffect(() => {
    const onShow = () => {
      refreshMember().then(() => {
        if (isMember()) { setWalled(false); resumeRef.current(); }
      });
      confirmPendingAdUnlock('qna_heming').then(ok => {
        if (ok) { setWalled(false); resumeRef.current(); }
      });
      if (walledRef.current && sessIdRef.current) {
        fetchUnlockStatus('qna_heming', sessIdRef.current).then(ok => {
          if (ok) {
            markQnaUnlocked(sessIdRef.current!);
            setWalled(false);
            resumeRef.current();
          }
        });
      }
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const hasCharts = !!(chartA && chartB);
  // 起盘后的命宫对照（invite 结果页同款简版，只读展示）——恢复/起盘后都出
  const brief: SimpleHeming | null = useMemo(
    () => (chartA && chartB ? simpleHeming(chartA, chartB) : null),
    [chartA, chartB],
  );

  // ─── 起盘（单次调用，返回 chart 给统一流程使用）──────────
  // 开源版不含后端 /api/generate：直接用本仓库的排盘引擎在浏览器里起盘
  const generateChart = useCallback(async (info: BirthInfo): Promise<ZiweiChart | null> => {
    try {
      return buildChart(info);
    } catch {
      return null;
    }
  }, []);

  // 表单是否填齐
  const isFormReady = (f: BirthFormState | null): boolean =>
    !!(f && f.year && f.month && f.day && f.gender && (f.unknownTime || (f.clockHour !== '' && f.clockMinute !== '')));

  // ─── 统一入口：起盘 + 合盘分析（含追问）───────────────────
  const runAnalysis = useCallback(async (q?: string) => {
    setFormError(null);
    if (!isFormReady(formA) || !isFormReady(formB)) {
      setFormError('请先填写双方完整出生信息');
      return;
    }
    // 首轮不过墙（追问的墙闸在 askFollowUp）：首轮必是新会话、额度必满——出了解读
    // 后表单即收起，再分析只能经「重新合盘」，而它清会话 id
    setAnalyzing(true);
    setStream({ q: q ?? '', text: '' });
    setAnalysisError(false);
    setAuthExpired(false);
    // 新轮从框顶开始流式；追问发起时用户在下方输入区，不滚的话新内容在其视口外长出来
    setTimeout(() => analysisRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);

    try {
      // 盘面复用优先（2026-11-09 档案续问错盘修法）：表单未动（快照一致）且有盘
      // 时沿用现有双盘，不重排——档案恢复的老行没有 origInput，反推表单重排会
      // 得到完全不同的盘（时辰退化子时、农历退化换算日），同 sessionId 落库把
      // 档案行盘面覆盖成错盘。改过生辰或首盘才按当前表单重建（上游 #52 保留：
      // 每次起盘跟当前表单走，避免编辑生辰后复用旧盘）
      let cA = chartA;
      let cB = chartB;
      const snap = JSON.stringify([formA, formB]);
      if (cA && cB && snap === formsSnapshotRef.current) {
        // 复用路径也要抬白名单：档案/回到上次恢复的盘再追问，问答计数/流年
        // 解锁键不能被启动 cleanup 重锁
        const sid = cA.sessionId;
        if (sid) touchSession(sid);
      } else {
        // 每次按当前表单起盘，避免编辑出生信息后复用旧盘（上游 #52）；
        // 农历输入换算失败（日期不存在）在此拦下
        const infoA = formToBirthInfo(formA!);
        const infoB = formToBirthInfo(formB!);
        if (!infoA || !infoB) {
          setFormError('农历日期不存在，请核对双方出生日期（闰月 / 当月天数）');
          return;
        }
        const [builtA, builtB] = await Promise.all([
          generateChart(infoA),
          generateChart(infoB),
        ]);
        if (!builtA || !builtB) {
          setAnalysisError(true);
          setAnalyzing(false);
          return;
        }
        cA = builtA;
        cB = builtB;
        // 会话 id 只在起盘动作生成，与盘的重建解耦（与 solo 口径一致：一次起盘
        // 一个 uuid）：本页已有会话（追问/恢复通道带来）沿用，首次起盘才生成
        const sid = sessIdRef.current ?? newSessionId();
        sessIdRef.current = sid;
        cA.sessionId = sid; // server interpret_done/档案按甲盘 sessionId 归因
        setChartA(cA);
        setChartB(cB);
        formsSnapshotRef.current = snap;
        // 数据事件面（docs/11 §1）：一次合盘起盘一记（同 id 自动去重）——复用盘
        // 的追问不算新起盘，不重记
        reportEventOnce('chart_new', sid, { chart_kind: 'heming', from: 'fresh' });
        touchSession(sid);
      }

      // 会员钥匙短路生效的合盘落台账 source=member（归因口径与 solo 一致；首轮
      // 也落——每段解读都计次后首轮即首段。unlockBy 自带每盘防重）
      const hk = cA.sessionId;
      if (hk && isMember() && !qnaUnlocked(hk)) unlockBy('qna_heming', hk, 'member');

      // 历史轮次全量回传（服务端 20 条窗口，与 solo 同口径）：追问的上下文——
      // 此前不带历史，服务端每轮孤立全量重分析，「继续追问」答非所续
      //（2026-11-09 真机反馈）。只传历史不带当前问（服务端把 question 收尾
      // 追加，重复发会双问）；空问补默认问（老档案首轮问句原样还原不悬空）
      const msgs = rounds.flatMap(r => [
        { role: 'user' as const, content: r.q || HEMING_DEFAULT_Q },
        { role: 'assistant' as const, content: r.a },
      ]);
      // 记账：首个流式增量到达才计（失败/空答不烧额度）——首轮综合分析与追问
      // 同计（2026-12-01 每段 AI 解读都计次）
      let counted = false;
      const acc = await streamAI('/api/v1/ziwei/heming',
        { chartA: cA, chartB: cB, question: q ?? undefined, messages: msgs },
        (_delta, full) => {
          if (!counted) {
            counted = true;
            const hk = cA.sessionId;
            if (hk && !qnaUnlocked(hk)) recordQnaAsk(hk);
          }
          setStream({ q: q ?? '', text: full });
        });
      if (!acc) throw new Error('empty');
      const nextRounds = [...rounds, { q: q ?? '', a: acc }];
      setRounds(nextRounds);
      // 本地最近一条会话（docs/10 §5.4）：heming「回到上次」的数据源。rounds
      // 全量留存（多轮会话），analysis 兼容字段留末轮全文（老读者回退用）
      saveLastSession('heming', {
        chart: cA, chartB: cB, formA: formA ?? undefined, formB: formB ?? undefined,
        analysis: acc, rounds: nextRounds,
      });
      setTimeout(() => analysisRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    } catch (e) {
      // 后端缺失（404）单独说明，而不是让用户反复重试
      if ((e as AIError).code === 'api-missing') setApiMissing(true);
      if ((e as AIError).code === 'auth-expired') setAuthExpired(true);
      setAnalysisError(true);
    } finally {
      setAnalyzing(false);
      setStream(null);
    }
  }, [formA, formB, chartA, chartB, rounds, generateChart]);

  // 追问入口（invite 结果页同款交互 + 同额度桶）：发送即清空输入框——问题以
  // 右对齐金色气泡回显在流里。撞墙时问句挂起不丢（解锁自动续答），输入框
  // 保留原文（InviteClient 同款）
  const askFollowUp = useCallback((text: string) => {
    const q = text.trim();
    if (!q || askingRef.current) return;
    const hKey = sessIdRef.current;
    if (!hKey || !qnaCanAsk(hKey)) {
      // 撞墙：问句挂起不丢，输入框保留原文（InviteClient 同款）；曝光与出墙走
      // hitWall。无会话 id 时（理论上到不了追问区）只出墙不报曝光
      pendingAskRef.current = q;
      setHasPendingAsk(true);
      if (hKey) hitWall(hKey); else setWalled(true);
      return;
    }
    // 会员短路的台账落账（source=member）在 runAnalysis 定下会话 id 之后统一做
    //（首轮/追问同处）
    setQuestion('');
    runAnalysis(q);
  }, [runAnalysis, hitWall]);

  // 续答：挂起的问题在钥匙生效后自动重发；流式中不硬插，短间隔重试到空闲
  const resumePendingAsk = useCallback(() => {
    const p = pendingAskRef.current;
    const hKey = sessIdRef.current;
    if (!p || !hKey || !qnaCanAsk(hKey)) return;
    if (askingRef.current) {
      setTimeout(() => resumeRef.current(), 600);
      return;
    }
    pendingAskRef.current = null;
    setHasPendingAsk(false);
    setWalled(false);
    setQuestion('');
    runAnalysis(p);
  }, [runAnalysis]);
  resumeRef.current = resumePendingAsk;

  // 分享解锁（docs/09 §7.4 双形态）：share_panel=true 时点「发送给朋友」才落账
  //（watchUnlock 回查命中续答）；旧版点即给。合规口径与 solo/invite 一致
  const shareUnlock = () => {
    const hKey = sessIdRef.current;
    if (!hKey) return;
    const title = '紫微合盘 · 看看你们的缘分';
    pushShareCard({ title, ch: 'qna' });
    if (sharePanelEnabled()) {
      stopWatchRef.current?.();
      stopWatchRef.current = watchUnlock('qna_heming', hKey, () => {
        markQnaUnlocked(hKey);
        setWalled(false);
        resumeRef.current();
      });
      openSharePanel({ title, ch: 'qna', lock: { kind: 'qna_heming', chartKey: hKey } });
      return;
    }
    unlockByShare('qna_heming', hKey);
    markQnaUnlocked(hKey);
    setWalled(false);
    resumeRef.current();
    miniToast('✦ 已解锁 · 继续追问');
  };

  // 回到表单态重起：清轮次与双盘（表单值保留，BirthForm 以 initialData 重新
  // 挂载即预填恢复的生辰，改哪方都行）；快照一并清，下次按当前表单重建
  const resetSession = useCallback(() => {
    if (analyzing) return; // 流式中不可点（按钮已禁用，双保险）
    setRounds([]);
    setStream(null);
    setChartA(null);
    setChartB(null);
    formsSnapshotRef.current = '';
    setFormError(null);
    setAnalysisError(false);
    // 墙与挂起一并清（新会话新额度，墙失义）
    setWalled(false);
    setHasPendingAsk(false);
    pendingAskRef.current = null;
    stopWatchRef.current?.();
    stopWatchRef.current = null;
    // 会话 id 一并清：「重新合盘」= 新会话新额度（本函数注释一直这么写，但 id
    // 此前没清——下一次起盘沿用旧 id，额度不重置；首轮计次后更会一轮就撞墙）。
    // 与 solo「← 重新起盘」同口径（一次起盘一个 uuid）
    sessIdRef.current = null;
  }, [analyzing]);

  const cardStyle = {
    background: isDark ? 'rgba(255,255,255,0.04)' : 'rgba(255,255,255,0.9)',
    border: `1px solid ${isDark ? 'rgba(255,255,255,0.1)' : 'rgba(200,160,60,0.2)'}`,
    borderRadius: '16px',
    padding: '24px',
  };

  const labelStyle = {
    fontSize: '10px', letterSpacing: '0.4em', color: 'var(--ac)', opacity: 0.7,
    marginBottom: '16px', display: 'block',
  };

  /** 追问问句气泡（invite 结果页同款：右对齐、金底金字） */
  const questionBubble = (q: string) => (
    <div style={{ textAlign: 'right', marginBottom: '8px' }}>
      <span style={{
        display: 'inline-block', maxWidth: '85%', fontSize: '12px',
        padding: '6px 12px', borderRadius: '12px', textAlign: 'left',
        background: 'rgba(212,168,67,0.08)', border: '1px solid rgba(212,168,67,0.18)',
        color: 'var(--ac-dim)',
      }}>{archiveQDisplay(q).label}</span>
    </div>
  );

  const errMsg = (inForm: boolean) => (
    <div style={{
      padding: '12px 16px', borderRadius: '10px', border: '1px solid var(--bdr)',
      background: 'var(--bg-card)', fontSize: '13px', color: 'var(--tx-2)',
      marginTop: inForm ? '14px' : '12px',
    }}>
      {authExpired
        ? '登录已过期，请回到小程序重新打开本页。'
        : apiMissing
          ? '合盘 AI 分析后端未就绪：默认直连 mistsee.offiai.cn，若你自建了后端，请在 .env.local 配置 NEXT_PUBLIC_AI_API_BASE 指向它（见 README「快速开始」）。'
          : '分析暂时不可用，请重试——此前的解读都还在。'}
    </div>
  );

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg-0)' }}>
      {/* 顶栏（invite 页同款视觉；标语移出——五个元素挤一行手机上折行） */}
      <header style={{
        position: 'sticky', top: 0, zIndex: 50,
        background: isDark ? 'rgba(2,8,16,0.88)' : 'rgba(250,245,235,0.92)',
        backdropFilter: 'blur(20px)', WebkitBackdropFilter: 'blur(20px)',
        borderBottom: '1px solid var(--bdr)',
        display: 'flex', alignItems: 'center', padding: '0 24px', height: '52px', gap: '16px',
      }}>
        <button onClick={() => router.push('/')} style={{
          display: 'flex', alignItems: 'center', gap: '4px', fontSize: '13px',
          color: 'var(--tx-3)', background: 'none', border: 'none', cursor: 'pointer',
          flexShrink: 0, whiteSpace: 'nowrap', padding: 0,
        }}>
          <span style={{ fontSize: '16px' }}>‹</span><span>返回</span>
        </button>
        <div style={{ width: '1px', height: '20px', background: 'var(--bdr-med)' }} />
        <span style={{ fontSize: '12px', color: 'var(--ac)', letterSpacing: '0.2em' }}>合盘分析</span>
        <div style={{ flex: 1 }} />
        {lastHeming && (
          <button
            onClick={() => applyRestored({
              chartA: lastHeming.chart as ZiweiChart,
              chartB: (lastHeming.chartB ?? undefined) as ZiweiChart,
              formA: lastHeming.formA ?? null,
              formB: lastHeming.formB ?? null,
              rounds: lastHeming.rounds,
              analysis: lastHeming.analysis,
            })}
            style={{ fontSize: '12px', color: 'var(--tx-3)', background: 'none',
              border: '1px solid var(--bdr-med)', borderRadius: '8px', padding: '4px 10px',
              cursor: 'pointer', flexShrink: 0, whiteSpace: 'nowrap' }}
          >
            回到上次
          </button>
        )}
        {/* 云端档案入口：会员紫（chart 页同色系，紧凑款） */}
        <button
          onClick={() => router.push('/archive')}
          style={{ fontSize: '12px', color: 'var(--vip)', background: 'var(--vip-bg)',
            border: '1px solid var(--vip-bdr)', borderRadius: '8px', padding: '4px 10px',
            cursor: 'pointer', flexShrink: 0, whiteSpace: 'nowrap' }}
        >
          ✦ 档案
        </button>
      </header>

      {/* 主体（invite 页同宽：720px 单列卡流） */}
      <div style={{ maxWidth: '720px', margin: '0 auto', padding: '32px 24px 80px' }}>

        {/* ── 未起盘：标题卡 + 双方表单卡 + CTA 卡（invite card 阶段同构）── */}
        {!hasCharts && (
          <>
            <div style={{ ...cardStyle, textAlign: 'center', marginBottom: '20px' }}>
              <div style={{ fontSize: '36px', color: 'var(--ac)', opacity: 0.2, marginBottom: '12px' }}>☯</div>
              <h1 style={{ fontSize: '19px', fontWeight: 600, letterSpacing: '0.1em', color: 'var(--tx-0)', marginBottom: '8px' }}>
                紫微合盘
              </h1>
              <p style={{ fontSize: '12px', color: 'var(--tx-3)', lineHeight: 1.7 }}>
                输入两个人的出生信息，AI 基于倪海厦体系<br />分析缘分匹配度、感情走向与相处建议
              </p>
            </div>

            {/* 甲方（表单 + 裂变入口：填好即可把邀请发给 TA） */}
            <div style={{ ...cardStyle, marginBottom: '20px' }}>
              <span style={labelStyle}>甲方 — A</span>
              <BirthForm
                hideSubmit
                initialData={formA ?? undefined}
                onSubmit={() => {}}
                onFormSave={setFormA}
              />
              <div style={{
                marginTop: '16px', textAlign: 'center',
                display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: '8px',
              }}>
                <HemingInviteButton form={formA} />
                <MyHemingInvites />
                <p style={{ fontSize: '10px', color: 'var(--tx-3)', lineHeight: 1.6 }}>
                  转发给 TA，对方填好生辰就能看到你们的合盘
                </p>
              </div>
            </div>

            {/* 乙方 */}
            <div style={{ ...cardStyle, marginBottom: '20px' }}>
              <span style={labelStyle}>乙方 — B</span>
              <BirthForm
                hideSubmit
                initialData={formB ?? undefined}
                onSubmit={() => {}}
                onFormSave={setFormB}
              />
            </div>

            {/* CTA（invite 回应按钮同款形态：全宽金渐变，收在表单卡之后） */}
            <div style={{ ...cardStyle, textAlign: 'center' }}>
              <button
                onClick={() => runAnalysis()}
                style={{
                  width: '100%', padding: '14px',
                  borderRadius: '16px', border: 'none',
                  background: analyzing
                    ? 'rgba(180,120,20,0.15)'
                    : 'linear-gradient(135deg, #9a6210, #c88020)',
                  color: analyzing ? 'rgba(120,80,10,0.4)' : '#fff8e8',
                  fontSize: '13px', fontWeight: 600, letterSpacing: '0.15em',
                  cursor: analyzing ? 'not-allowed' : 'pointer',
                  boxShadow: analyzing ? 'none' : '0 4px 16px rgba(140,100,20,0.25)',
                }}
              >
                {analyzing ? '正在对比双方命盘…' : '开始合盘分析'}
              </button>
              {analyzing && (
                <div style={{
                  width: '18px', height: '18px', margin: '16px auto 0',
                  border: '2px solid var(--bdr-med)', borderTopColor: 'var(--ac)',
                  borderRadius: '50%', animation: 'spin 0.8s linear infinite',
                }} />
              )}
              {formError && (
                <div style={{ marginTop: '14px', fontSize: '12px', color: '#dc2626', lineHeight: 1.7 }}>
                  {formError}
                </div>
              )}
              {analysisError && errMsg(true)}
            </div>
          </>
        )}

        {/* ── 已起盘：命宫对照卡（invite 结果卡同款）+ 分析卡 ── */}
        {hasCharts && chartA && chartB && (
          <>
            <div style={{ ...cardStyle, marginBottom: '20px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px' }}>
                <span style={{ ...labelStyle, marginBottom: 0 }}>双方命宫对照</span>
                {/* 合盘分享卡（HemingShareCard 双宫对照 680×420）——此前走无卡分支
                    弹窗只剩文字按钮（2026-11-09 真机反馈「分享出去的好丑」） */}
                <ShareButton
                  title="紫微合盘 · 看看你们的缘分"
                  highlight={brief?.highlight ?? undefined}
                  heming={{ chartA, chartB }}
                  label="✦ 分享合盘"
                />
              </div>

              {/* 命宫对照（invite 结果页同款双格 + 金 ×） */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', gap: '12px', alignItems: 'center', marginBottom: brief?.highlight ? '14px' : '0' }}>
                <div style={{ textAlign: 'center', padding: '14px 8px', background: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(255,250,235,0.7)', borderRadius: '12px' }}>
                  <div style={{ fontSize: '10px', color: 'var(--tx-3)', marginBottom: '6px' }}>甲方命宫</div>
                  <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--ac)', letterSpacing: '0.05em' }}>
                    {brief?.aMing.length ? brief.aMing.join('·') : '空宫'}
                  </div>
                  {brief?.aTemper && <div style={{ fontSize: '10px', color: 'var(--tx-3)', marginTop: '4px' }}>{brief.aTemper}</div>}
                </div>
                <div style={{ fontSize: '18px', color: 'var(--ac)', opacity: 0.5 }}>×</div>
                <div style={{ textAlign: 'center', padding: '14px 8px', background: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(255,250,235,0.7)', borderRadius: '12px' }}>
                  <div style={{ fontSize: '10px', color: 'var(--tx-3)', marginBottom: '6px' }}>乙方命宫</div>
                  <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--ac)', letterSpacing: '0.05em' }}>
                    {brief?.bMing.length ? brief.bMing.join('·') : '空宫'}
                  </div>
                  {brief?.bTemper && <div style={{ fontSize: '10px', color: 'var(--tx-3)', marginTop: '4px' }}>{brief.bTemper}</div>}
                </div>
              </div>

              {/* 契合亮点（金框条，invite 同款） */}
              {brief?.highlight && (
                <div style={{
                  padding: '14px 16px', borderRadius: '12px',
                  background: isDark ? 'rgba(212,168,67,0.08)' : 'rgba(212,168,67,0.07)',
                  border: `1px solid ${isDark ? 'rgba(212,168,67,0.25)' : 'rgba(212,168,67,0.3)'}`,
                  fontSize: '13px', color: 'var(--tx-1)', lineHeight: 1.8, marginBottom: '14px',
                }}>
                  <span style={{ color: 'var(--ac)', fontWeight: 600 }}>契合亮点 · </span>{brief.highlight}
                </div>
              )}

              {/* 邀请入口与重新合盘：一行两个轻操作（裂变常驻不丢，docs/09 §3.1） */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <HemingInviteButton form={formA} label="☯ 邀请 TA 合盘" />
                <button
                  onClick={resetSession}
                  disabled={analyzing}
                  style={{ fontSize: '12px', color: 'var(--tx-3)', background: 'none',
                    border: 'none', cursor: analyzing ? 'not-allowed' : 'pointer',
                    padding: '2px 4px', textDecoration: 'underline', textUnderlineOffset: 2,
                    whiteSpace: 'nowrap' }}
                >
                  ‹ 重新合盘（修改双方生辰）
                </button>
              </div>
            </div>

            {/* AI 分析卡：轮次堆叠 + 追问区（会话开始后常驻） */}
            <div ref={analysisRef} style={cardStyle}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '18px' }}>
                <span style={{ color: 'var(--ac)', opacity: 0.6 }}>◉</span>
                <span style={{ fontSize: '11px', letterSpacing: '0.3em', color: 'var(--tx-3)' }}>合盘分析 · HEMING</span>
              </div>

              {/* 已完成轮次（问句右对齐金气泡 + AI 作答——invite 追问记录同款） */}
              {rounds.map((r, i) => (
                <div key={i} style={{ marginBottom: i < rounds.length - 1 || stream ? '18px' : 0 }}>
                  {r.q && questionBubble(r.q)}
                  <AiContent text={r.a} />
                </div>
              ))}

              {/* 流式中的新轮（问句气泡先回显，文字未到先给 spinner） */}
              {stream && (
                <div>
                  {stream.q && questionBubble(stream.q)}
                  {!stream.text && (
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', padding: '24px 0', color: 'var(--tx-3)', fontSize: '13px' }}>
                      <div style={{
                        width: '14px', height: '14px',
                        border: '2px solid var(--bdr-med)', borderTopColor: 'var(--ac)',
                        borderRadius: '50%', animation: 'spin 0.8s linear infinite',
                      }} />
                      正在对比双方命盘…
                    </div>
                  )}
                  {stream.text && <AiContent text={stream.text} streaming />}
                </div>
              )}

              {/* 追问墙（docs/09 §4：免费 N 问后三把钥匙；问句挂起不丢） */}
              {walled && (
                <div ref={wallRef} style={{
                  margin: '14px 0 4px', padding: '14px 16px', borderRadius: '12px',
                  background: 'var(--vip-bg)', border: '1px solid var(--vip-bdr)',
                }}>
                  <p style={{ fontSize: '12px', color: 'var(--tx-1)', lineHeight: 1.8, margin: `0 0 ${hasPendingAsk ? 6 : 12}px` }}>
                    这次合盘的 {QNA_FREE_LIMIT} 次免费解读已经用完。开通会员处处不限，
                    <span style={{ color: 'var(--tx-3)' }}>或分享一次、看段光影，<b>这次合盘</b>的解读同样不限次数。</span>
                  </p>
                  {hasPendingAsk && (
                    <p style={{ fontSize: '11px', color: 'var(--ac)', opacity: 0.85, margin: '0 0 12px' }}>
                      ✦ 你刚才的问题已留着，解锁后自动接着解读
                    </p>
                  )}
                  {/* 锁面三层（2026-11-30 拍板，docs/11 §4.1）：会员通栏实底居首；分享与
                      光影两枚同款金边胶囊并列次行，左右按 keyOrder 每次弹出重掷；
                      「先不问」文字链垫底 */}
                  <button onClick={() => openPaySheet('member')} style={{
                    display: 'block', width: '100%', padding: '10px', borderRadius: '10px', border: 'none',
                    background: 'var(--vip-grad)', color: 'white',
                    fontSize: '12px', fontWeight: 600, letterSpacing: '0.08em', cursor: 'pointer',
                  }}>
                    ✦ 会员解锁 · 处处不限
                  </button>
                  <div style={{ display: 'flex', gap: '8px', marginTop: '8px' }}>
                    {(keyOrder === 'share_first' ? ['share', 'ad'] : ['ad', 'share']).map((k) => (
                      k === 'share' ? (
                        <button key="share" onClick={shareUnlock} style={keyPillStyle}>
                          ✦ 分享解锁 · 本次合盘不限次
                        </button>
                      ) : (
                        <button
                          key="ad"
                          onClick={() => { const hk = sessIdRef.current; if (hk) openAdUnlock('qna_heming', hk); }}
                          style={keyPillStyle}
                        >
                          ✦ 光影解锁 · 本次合盘不限次
                        </button>
                      )
                    ))}
                  </div>
                  <div style={{ display: 'flex', gap: '8px', justifyContent: 'center', marginTop: '10px' }}>
                    <button
                      onClick={() => { pendingAskRef.current = null; setHasPendingAsk(false); setWalled(false); }}
                      style={{ fontSize: '11px', color: 'var(--tx-3)', background: 'transparent', border: 'none', cursor: 'pointer', padding: '2px 6px', textDecoration: 'underline', textUnderlineOffset: 2 }}
                    >
                      先不问
                    </button>
                  </div>
                </div>
              )}

              {/* 追问区（首轮分析开始即出现并常驻——流式期间不再卸载）。
                  不放任何裂变入口：邀请在上方对照卡、回访在表单卡（成对出现），
                  追问区只管追问（2026-11-09 真机反馈「邀请按钮重复/位置怪」） */}
              <div style={{ borderTop: '1px solid var(--bdr)', margin: '18px 0 14px' }} />
              <div style={{ fontSize: '11px', letterSpacing: '0.2em', color: 'var(--tx-3)', marginBottom: '12px' }}>
                针对此次合盘继续追问
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '4px' }}>
                {QUICK_QUESTIONS.map(q => (
                  <button
                    key={q}
                    onClick={() => askFollowUp(q)}
                    disabled={analyzing}
                    style={chipStyle(analyzing)}
                    onMouseEnter={e => { if (!analyzing) (e.currentTarget as HTMLElement).style.borderColor = 'var(--ac)'; }}
                    onMouseLeave={e => { (e.currentTarget as HTMLElement).style.borderColor = 'var(--ac-bdr)'; }}
                  >
                    {q}
                  </button>
                ))}
              </div>

              {/* 输入框 + 追问按钮（invite 同款形态：发送清空、空输入禁发） */}
              <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
                <input
                  type="text"
                  value={question}
                  onChange={e => setQuestion(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && !analyzing) askFollowUp(question); }}
                  placeholder="继续追问，如：哪几年是两人感情关键期？"
                  disabled={analyzing}
                  style={{
                    flex: 1, fontSize: '13px', padding: '10px 12px',
                    borderRadius: '10px', border: '1px solid var(--bdr-med)',
                    background: 'var(--bg-card)', color: 'var(--tx-1)', outline: 'none',
                  }}
                />
                <button
                  onClick={() => askFollowUp(question)}
                  disabled={analyzing || !question.trim()}
                  style={{
                    padding: '10px 20px', borderRadius: '10px', border: 'none',
                    background: analyzing || !question.trim() ? 'var(--bg-2)' : 'var(--tx-0)',
                    color: analyzing || !question.trim() ? 'var(--tx-2)' : 'white',
                    fontSize: '13px', fontWeight: 500, whiteSpace: 'nowrap',
                    cursor: analyzing || !question.trim() ? 'not-allowed' : 'pointer',
                  }}
                >
                  {analyzing ? '分析中…' : '追问'}
                </button>
              </div>
              {formError && (
                <div style={{ marginTop: '10px', fontSize: '12px', color: '#dc2626' }}>{formError}</div>
              )}
              {analysisError && errMsg(false)}
            </div>
          </>
        )}
      </div>

      <style>{`
        @media (max-width: 680px) {
          .heming-grid { grid-template-columns: 1fr !important; }
        }
      `}</style>
    </div>
  );
}
