/**
 * Project progress card (botmux docs/zh/project-card.md, multi-topic.md): one project per chat,
 * kept in $TGMUX_HOME/projects/<chatId>.json, shown as one pinned message edited in place.
 * Sub-tasks come from `tgmux dispatch` (a forum topic per task) and `tgmux report`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { escapeHtml } from '../render.js';

export type TaskStatus = 'pending' | 'in_progress' | 'blocked' | 'completed' | 'failed';
export const TASK_STATUS: Record<TaskStatus, string> = { pending: '未開始', in_progress: '進行中', blocked: '阻塞', completed: '已完成', failed: '失敗' };
const STATUS_ICON: Record<TaskStatus, string> = { pending: '⚪', in_progress: '🔵', blocked: '🔴', completed: '✅', failed: '❌' };

export interface ProjectTask {
  id: string;
  title: string;
  desc?: string;
  bot: string;
  threadId?: number;
  status: TaskStatus;
  note?: string;
  updatedAt: number;
}

export interface Project {
  chatId: number;
  title: string;
  goal: string;
  phase: string;
  focus: string;
  progress?: number;
  remaining: string[];
  blockers: string[];
  milestones: { text: string; at: number }[];
  nextMilestone?: string;
  status: 'active' | 'closed';
  tasks: ProjectTask[];
  /** The controller's conversation (reports are delivered there). */
  controller: { bot: string; threadId?: number };
  card?: { messageId: number; bot: string };
  createdAt: number;
  updatedAt: number;
}

export interface ProjectUpdate {
  goal?: string;
  phase?: string;
  focus?: string;
  progress?: number;
  remaining?: string;
  blocker?: string;
  clearBlockers?: boolean;
  milestone?: string;
  nextMilestone?: string;
}

export class ProjectStore {
  constructor(readonly dir: string) {}

  private file(chatId: number): string {
    return path.join(this.dir, `${Math.trunc(chatId)}.json`);
  }

  get(chatId: number): Project | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.file(chatId), 'utf8'));
    } catch {
      return undefined;
    }
  }

  save(p: Project): void {
    p.updatedAt = Date.now();
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const f = this.file(p.chatId);
    const tmp = `${f}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(p, null, 1) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, f);
  }

  init(chatId: number, o: { title: string; goal: string; phase?: string; focus?: string; controller: { bot: string; threadId?: number } }): Project {
    if (this.get(chatId)) throw new Error('這個聊天已經有專案了；要繼續請用 tgmux project update 或 resume');
    if (!o.title.trim() || !o.goal.trim()) throw new Error('--title 和 --goal 必填');
    const now = Date.now();
    const p: Project = {
      chatId,
      title: o.title.trim().slice(0, 80),
      goal: o.goal.trim().slice(0, 500),
      phase: o.phase?.trim() || '規劃',
      focus: o.focus?.trim() || '拆解並派發首批子任務',
      remaining: [],
      blockers: [],
      milestones: [],
      status: 'active',
      tasks: [],
      controller: o.controller,
      createdAt: now,
      updatedAt: now,
    };
    this.save(p);
    return p;
  }

  update(p: Project, u: ProjectUpdate): Project {
    if (u.goal !== undefined) p.goal = u.goal.slice(0, 500);
    if (u.phase !== undefined) p.phase = u.phase.slice(0, 60);
    if (u.focus !== undefined) p.focus = u.focus.slice(0, 200);
    if (u.progress !== undefined) {
      if (!Number.isInteger(u.progress) || u.progress < 0 || u.progress > 100) throw new Error('--progress 要是 0-100 的整數');
      p.progress = u.progress;
    }
    if (u.remaining !== undefined) p.remaining = u.remaining.split(/[；;·\n]/).map((s) => s.trim()).filter(Boolean).slice(0, 20);
    if (u.clearBlockers) p.blockers = [];
    if (u.blocker) p.blockers = [...p.blockers, u.blocker.slice(0, 200)].slice(-10);
    if (u.milestone) p.milestones = [...p.milestones, { text: u.milestone.slice(0, 200), at: Date.now() }].slice(-20);
    if (u.nextMilestone !== undefined) p.nextMilestone = u.nextMilestone.slice(0, 200) || undefined;
    this.save(p);
    return p;
  }

  close(p: Project, milestone?: string): Project {
    p.status = 'closed';
    p.progress = 100;
    p.phase = '已完成';
    p.blockers = [];
    p.remaining = [];
    if (milestone) p.milestones = [...p.milestones, { text: milestone, at: Date.now() }].slice(-20);
    this.save(p);
    return p;
  }

  resume(p: Project, u: ProjectUpdate): Project {
    p.status = 'active';
    return this.update(p, u);
  }

  addTask(p: Project, t: Omit<ProjectTask, 'id' | 'updatedAt' | 'status'> & { status?: TaskStatus }): ProjectTask {
    const task: ProjectTask = { id: crypto.randomBytes(3).toString('hex'), status: 'pending', updatedAt: Date.now(), ...t };
    p.tasks.push(task);
    this.save(p);
    return task;
  }

  /** Every project (dashboard / reports from a topic whose chat has one). */
  all(): Project[] {
    try {
      return fs
        .readdirSync(this.dir)
        .filter((f) => /^-?\d+\.json$/.test(f))
        .map((f) => this.get(Number(f.slice(0, -5))))
        .filter((p): p is Project => !!p);
    } catch {
      return [];
    }
  }
}

function topicLink(chatId: number, threadId?: number): string | undefined {
  const id = String(chatId);
  if (!threadId || !id.startsWith('-100')) return undefined;
  return `https://t.me/c/${id.slice(4)}/${threadId}`;
}

/** The card (HTML). */
export function renderProject(p: Project): string {
  const done = p.status === 'closed';
  const by = (s: TaskStatus) => p.tasks.filter((t) => t.status === s).length;
  const summary = [by('blocked') && `${by('blocked')} 項阻塞`, by('in_progress') && `${by('in_progress')} 項進行中`, by('pending') && `${by('pending')} 項未開始`, by('completed') && `${by('completed')} 項已完成`, by('failed') && `${by('failed')} 項失敗`].filter(Boolean).join(' · ');
  const lines = [
    `📋 <b>${escapeHtml(p.title)}</b>　${done ? '✅ 已完成' : '🔵 進行中'}`,
    `<b>目標</b>：${escapeHtml(p.goal)}`,
    `<b>階段</b>：${escapeHtml(p.phase)}${p.progress !== undefined ? `（${p.progress}%）` : ''}`,
    `<b>當前推進</b>：${escapeHtml(p.focus)}`,
  ];
  if (summary) lines.push(`<b>推進概況</b>：${summary}`);
  if (p.blockers.length) lines.push('', '<b>待決策／阻塞</b>', ...p.blockers.map((b, i) => `${i + 1}. ${escapeHtml(b)}`));
  const order: TaskStatus[] = ['blocked', 'in_progress', 'pending', 'failed', 'completed'];
  const tasks = [...p.tasks].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  if (tasks.length) {
    lines.push('', '<b>子任務</b>');
    for (const t of tasks.slice(0, 20)) {
      const link = topicLink(p.chatId, t.threadId);
      const name = link ? `<a href="${escapeHtml(link)}">${escapeHtml(t.title)}</a>` : escapeHtml(t.title);
      lines.push(`${STATUS_ICON[t.status]} ${name} · ${escapeHtml(t.bot)} · ${TASK_STATUS[t.status]}${t.note ? `\n   <i>${escapeHtml(t.note.replace(/\s+/g, ' ').slice(0, 120))}</i>` : ''}`);
    }
    if (tasks.length > 20) lines.push(`<i>另有 ${tasks.length - 20} 項</i>`);
  }
  if (p.remaining.length) lines.push('', '<b>待辦計劃</b>', ...p.remaining.slice(0, 5).map((r) => `• ${escapeHtml(r)}`));
  const ms = p.milestones.slice(-3);
  if (ms.length || p.nextMilestone) {
    lines.push('', '<b>最近里程碑</b>');
    for (const m of ms) lines.push(`• ${escapeHtml(m.text)}`);
    if (p.nextMilestone) lines.push(`➡️ 下一節點：${escapeHtml(p.nextMilestone)}`);
  }
  lines.push('', `<i>更新於 ${new Date(p.updatedAt).toLocaleString('zh-TW', { hour12: false })}</i>`);
  return lines.join('\n');
}

/** Orchestrator protocol for the controller bot of a project-mode chat (envelope block). */
export const PROJECT_PROTOCOL = `<tgmux_project>你是本群的專案主控。每輪：先 tgmux project status 讀狀態；有變化就 tgmux project update（--phase/--focus/--remaining/--blocker/--clear-blockers/--milestone/--next-milestone/--progress）；沒有專案時，使用者要啟動專案就 tgmux project init --title <名> --goal <目標>。把工作拆成子任務交給其他 bot：tgmux dispatch <bot> --title <具體標題，最多 24 字> '<任務說明>'（每個子任務開一個話題，自動登記到進度卡）；子任務 bot 會用 tgmux report 回報，回報會送到你這裡。完成時 tgmux project close --milestone <成果>。向使用者匯報前先核對進度卡。</tgmux_project>`;

/** Line for a worker that got a dispatched task. */
export function workerNote(title: string): string {
  return `完成或受阻時，用 tgmux report '<結果摘要>' --status completed|blocked|failed|in_progress 回報（會同步到專案進度卡並交回派工方）；必要時也可以在這個話題用 tgmux send 告訴使用者。子任務：${title}`;
}
