/**
 * Project progress card (botmux docs/zh/project-card.md, multi-topic.md): one project per chat,
 * kept in $TGMUX_HOME/projects/<chatId>.json, shown as one pinned message edited in place.
 * Sub-tasks come from `tgmux dispatch` (a forum topic per task) and `tgmux report`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { currentLocale, t } from '../i18n/index.js';
import { escapeHtml } from '../render.js';

export type TaskStatus = 'pending' | 'in_progress' | 'blocked' | 'completed' | 'failed';
/** Status labels, in the caller's locale (getters: evaluated at use). */
export const TASK_STATUS: Record<TaskStatus, string> = {
  get pending() {
    return t('chat.project.status.pending');
  },
  get in_progress() {
    return t('chat.project.status.in_progress');
  },
  get blocked() {
    return t('chat.project.status.blocked');
  },
  get completed() {
    return t('chat.project.status.completed');
  },
  get failed() {
    return t('chat.project.status.failed');
  },
};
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
    if (this.get(chatId)) throw new Error(t('chat.project.exists'));
    if (!o.title.trim() || !o.goal.trim()) throw new Error(t('chat.project.required'));
    const now = Date.now();
    const p: Project = {
      chatId,
      title: o.title.trim().slice(0, 80),
      goal: o.goal.trim().slice(0, 500),
      phase: o.phase?.trim() || t('chat.project.defaultPhase'),
      focus: o.focus?.trim() || t('chat.project.defaultFocus'),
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
      if (!Number.isInteger(u.progress) || u.progress < 0 || u.progress > 100) throw new Error(t('chat.project.progressRange'));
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
    p.phase = t('chat.project.closedPhase');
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
  const by = (s: TaskStatus) => p.tasks.filter((x) => x.status === s).length;
  const summary = (['blocked', 'in_progress', 'pending', 'completed', 'failed'] as const)
    .filter((s) => by(s))
    .map((s) => t(`chat.project.sum.${s}`, { n: by(s) }))
    .join(' · ');
  const lines = [
    t('chat.project.card.title', { title: escapeHtml(p.title), state: done ? t('chat.project.card.done') : t('chat.project.card.active') }),
    t('chat.project.card.goal', { goal: escapeHtml(p.goal) }),
    t('chat.project.card.phase', { phase: escapeHtml(p.phase), progress: p.progress !== undefined ? t('chat.project.card.progress', { n: p.progress }) : '' }),
    t('chat.project.card.focus', { focus: escapeHtml(p.focus) }),
  ];
  if (summary) lines.push(t('chat.project.card.summary', { summary }));
  if (p.blockers.length) lines.push('', t('chat.project.card.blockers'), ...p.blockers.map((b, i) => `${i + 1}. ${escapeHtml(b)}`));
  const order: TaskStatus[] = ['blocked', 'in_progress', 'pending', 'failed', 'completed'];
  const tasks = [...p.tasks].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  if (tasks.length) {
    lines.push('', t('chat.project.card.tasks'));
    for (const task of tasks.slice(0, 20)) {
      const link = topicLink(p.chatId, task.threadId);
      const name = link ? `<a href="${escapeHtml(link)}">${escapeHtml(task.title)}</a>` : escapeHtml(task.title);
      lines.push(`${STATUS_ICON[task.status]} ${name} · ${escapeHtml(task.bot)} · ${TASK_STATUS[task.status]}${task.note ? `\n   <i>${escapeHtml(task.note.replace(/\s+/g, ' ').slice(0, 120))}</i>` : ''}`);
    }
    if (tasks.length > 20) lines.push(t('chat.project.card.moreTasks', { n: tasks.length - 20 }));
  }
  if (p.remaining.length) lines.push('', t('chat.project.card.remaining'), ...p.remaining.slice(0, 5).map((r) => `• ${escapeHtml(r)}`));
  const ms = p.milestones.slice(-3);
  if (ms.length || p.nextMilestone) {
    lines.push('', t('chat.project.card.milestones'));
    for (const m of ms) lines.push(`• ${escapeHtml(m.text)}`);
    if (p.nextMilestone) lines.push(t('chat.project.card.next', { text: escapeHtml(p.nextMilestone) }));
  }
  lines.push('', t('chat.project.card.updated', { time: new Date(p.updatedAt).toLocaleString(currentLocale() === 'en' ? 'en-US' : 'zh-TW', { hour12: false }) }));
  return lines.join('\n');
}

/** Orchestrator protocol for the controller bot of a project-mode chat (envelope block), in the chat's locale. */
export function projectProtocol(): string {
  return t('chat.project.protocol');
}

/** Line for a worker that got a dispatched task. */
export function workerNote(title: string): string {
  return t('chat.project.workerNote', { title });
}
