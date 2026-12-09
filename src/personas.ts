import fs from "node:fs";
import path from "node:path";
import type { PersonaItem } from "./types.js";

const MAX_PERSONAS = 50;
const MAX_PERSONA_NAME_CHARS = 24;
const MAX_PERSONA_PROMPT_CHARS = 6000;

interface PersonaStoreData {
  nextSeq: number;
  items: PersonaItem[];
}

export interface PersonaStoreOptions {
  dataDir: string;
  maxPersonas?: number;
}

export function normalizePersonaName(raw: string): string {
  return raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_PERSONA_NAME_CHARS);
}

export class PersonaStore {
  private readonly filePath: string;
  private readonly maxPersonas: number;

  constructor(options: PersonaStoreOptions) {
    fs.mkdirSync(options.dataDir, { recursive: true });
    this.filePath = path.join(options.dataDir, "personas.json");
    this.maxPersonas = options.maxPersonas ?? MAX_PERSONAS;
  }

  private load(): PersonaStoreData {
    if (!fs.existsSync(this.filePath)) {
      return { nextSeq: 1, items: [] };
    }
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersonaStoreData>;
      const items: PersonaItem[] = Array.isArray(parsed.items)
        ? parsed.items
            .filter(
              (item): item is PersonaItem =>
                Boolean(item) &&
                typeof item.id === "string" &&
                item.id.trim().length > 0 &&
                typeof item.name === "string" &&
                item.name.trim().length > 0 &&
                typeof item.prompt === "string" &&
                item.prompt.trim().length > 0
            )
            .map((item) => ({
              id: item.id.trim(),
              name: normalizePersonaName(item.name),
              prompt: item.prompt.trim().slice(0, MAX_PERSONA_PROMPT_CHARS),
              createdBy: typeof item.createdBy === "number" ? item.createdBy : 0,
              createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
              updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
            }))
        : [];

      const maxExistingSeq = items.reduce((max, item) => {
        const m = item.id.match(/^p(\d+)$/);
        return m ? Math.max(max, Number.parseInt(m[1], 10)) : max;
      }, 0);
      const nextSeq =
        typeof parsed.nextSeq === "number" && Number.isSafeInteger(parsed.nextSeq)
          ? Math.max(parsed.nextSeq, maxExistingSeq + 1)
          : maxExistingSeq + 1;

      return { nextSeq, items };
    } catch {
      return { nextSeq: 1, items: [] };
    }
  }

  private save(data: PersonaStoreData): void {
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }

  list(): PersonaItem[] {
    return this.load().items;
  }

  getById(id: string | null | undefined): PersonaItem | null {
    if (!id) return null;
    const clean = id.trim();
    if (!clean) return null;
    return this.load().items.find((item) => item.id === clean) ?? null;
  }

  /**
   * 支持按：1) 列表序号（1..N）、2) 内部 ID（p1）、3) 精确名称（忽略大小写）查找人格
   */
  findByRef(ref: string): PersonaItem | null {
    const clean = ref.trim();
    if (!clean) return null;
    const items = this.load().items;
    if (items.length === 0) return null;

    if (/^\d+$/.test(clean)) {
      const idx = Number.parseInt(clean, 10);
      if (idx >= 1 && idx <= items.length) {
        return items[idx - 1];
      }
    }

    const lower = clean.toLowerCase();
    const byId = items.find((item) => item.id.toLowerCase() === lower);
    if (byId) return byId;

    const byName = items.find((item) => item.name.toLowerCase() === lower);
    if (byName) return byName;

    return null;
  }

  /**
   * 录入或更新人格：若同名人格已存在则原地更新其提示词，保持 ID 与已有绑定不变。
   */
  upsert(
    rawName: string,
    rawPrompt: string,
    createdBy: number
  ): { item: PersonaItem; updated: boolean; total: number; max: number } {
    const name = normalizePersonaName(rawName);
    const prompt = rawPrompt.trim().slice(0, MAX_PERSONA_PROMPT_CHARS);
    if (!name) {
      throw new Error("人格名称不能为空。");
    }
    if (!prompt) {
      throw new Error("人格设定内容不能为空。");
    }

    const data = this.load();
    const now = Date.now();
    const existing = data.items.find((item) => item.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      existing.name = name;
      existing.prompt = prompt;
      existing.updatedAt = now;
      this.save(data);
      return { item: existing, updated: true, total: data.items.length, max: this.maxPersonas };
    }

    if (data.items.length >= this.maxPersonas) {
      throw new Error(`人格库已达上限（最多 ${this.maxPersonas} 个），请先用 /persona del 删除不需要的人格。`);
    }

    const item: PersonaItem = {
      id: `p${data.nextSeq}`,
      name,
      prompt,
      createdBy,
      createdAt: now,
      updatedAt: now,
    };
    data.nextSeq += 1;
    data.items.push(item);
    this.save(data);
    return { item, updated: false, total: data.items.length, max: this.maxPersonas };
  }

  removeByRef(ref: string): PersonaItem | null {
    const data = this.load();
    const target = this.findByRef(ref);
    if (!target) return null;
    const idx = data.items.findIndex((item) => item.id === target.id);
    if (idx === -1) return null;
    const [removed] = data.items.splice(idx, 1);
    this.save(data);
    return removed;
  }
}
