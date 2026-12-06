import Database from 'better-sqlite3';
import { deriveProjectKey } from './project-key.js';
import type {
  ParsedSession, SessionMessage, ToolCallEntry, FileChangeEntry,
  ContentBlock, CostBreakdown, RawLogEntry,
} from './types.js';

const LIVE_THRESHOLD_MS = 60_000;
const DONE_THRESHOLD_MS = 5 * 60_000;

const FILE_TOOLS: Record<string, 'read' | 'write' | 'edit'> = {
  read: 'read',
  write: 'write',
  edit: 'edit',
};

function deriveStatus(timeUpdatedMs: number): 'live' | 'waiting' | 'done' {
  const ageMs = Date.now() - timeUpdatedMs;
  if (ageMs < LIVE_THRESHOLD_MS) return 'live';
  if (ageMs < DONE_THRESHOLD_MS) return 'waiting';
  return 'done';
}

function parseModel(modelJson: string): string {
  const parsed = JSON.parse(modelJson);
  if (parsed.providerID && parsed.id) {
    return `${parsed.providerID}/${parsed.id}`;
  }
  // If the model doesn't have the expected structure, treat as invalid
  throw new Error('Invalid model structure');
}

function buildCostBreakdown(
  toolCalls: ToolCallEntry[],
  totalCost: number,
): CostBreakdown {
  const byTool: Record<string, { calls: number; cost: number }> = {};

  // Count calls per tool
  for (const tc of toolCalls) {
    const existing = byTool[tc.toolName];
    if (existing) {
      existing.calls++;
    } else {
      byTool[tc.toolName] = { calls: 1, cost: 0 };
    }
  }

  // When tool calls exist, all cost is attributed to tools
  // When no tool calls, all cost is conversation cost
  const toolCost = toolCalls.length > 0 ? totalCost : 0;
  const conversationCost = toolCalls.length > 0 ? 0 : totalCost;

  return {
    byTool,
    conversationCost,
    toolCost,
    totalCost,
  };
}

function timestampFromMs(ms: number): string {
  return new Date(ms).toISOString();
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}

function summarizeMessage(
  isTextOnly: boolean,
  contentString: string,
  toolNames: string[],
): string {
  if (!isTextOnly && toolNames.length > 0) {
    return `Tool calls: ${toolNames.join(', ')}`;
  }
  return contentString ? truncate(contentString, 60) : '(no text)';
}

function columnExists(db: Database.Database, tableName: string, columnName: string): boolean {
  try {
    const info = db.prepare(`PRAGMA table_info(${tableName})`).all();
    return (info as Array<{ name: string }>).some(col => col.name === columnName);
  } catch {
    return false;
  }
}

interface MessageRow {
  id: string;
  time_created: number | null;
  time_updated: number;
  data: string;
  type?: 'user' | 'assistant';
}

interface MessageData {
  role?: string;
  text?: string;
  content?: unknown[];
}

interface MessagePart {
  type: string;
  id?: string;
  tool?: string;
  name?: string;
  text?: string;
  callID?: string;
  state?: Record<string, unknown>;
}

function readObject<T>(json: string): T | undefined {
  try {
    const value: unknown = JSON.parse(json);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as T;
  } catch {
    // Malformed message and part payloads need not discard a conversation.
  }
  return undefined;
}

function readToolOutput(state: Record<string, unknown>): string | undefined {
  if (state['output'] !== undefined) {
    return typeof state['output'] === 'string' ? state['output'] : JSON.stringify(state['output']);
  }
  if (Array.isArray(state['content'])) {
    return state['content'].flatMap(part =>
      part?.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
    ).join('\n');
  }
  const error = state['error'];
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return undefined;
}

export async function listOpenCodeSessions(
  dbPath: string,
  sourceId: string,
): Promise<ParsedSession[]> {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });

  const readSessions = (v2: boolean, seen?: ReadonlySet<string>): ParsedSession[] => {
    const sessionTable = v2 ? 'session_v2' : 'session';
    const hasSessionTimeCreated = columnExists(db, sessionTable, 'time_created');
    const hasMessageTimeCreated = columnExists(db, 'message', 'time_created');
    const hasPartTimeCreated = columnExists(db, 'part', 'time_created');

    const rows = db.prepare(`
      SELECT * FROM ${sessionTable} ORDER BY ${hasSessionTimeCreated ? 'time_created' : 'time_updated'}
    `).all();
    const msgStmt = db.prepare<[string], MessageRow>(v2 ? `
      SELECT id, type, time_created, time_updated, data
      FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY seq
    ` : `
      SELECT * FROM message WHERE session_id = ?
      ORDER BY ${hasMessageTimeCreated ? 'time_created' : 'time_updated'}
    `);
    const partStmt = v2 && !columnExists(db, 'session_part', 'ordinal')
      ? undefined // Early OpenCode 2 databases stored assistant parts inline.
      : db.prepare<[{ message: string; session: string }], { data: string; call_id?: string | null }>(v2 ? `
        SELECT data, call_id FROM session_part WHERE message_id = @message AND session_id = @session
        ORDER BY ordinal
      ` : `
        SELECT data FROM part WHERE message_id = @message
        ORDER BY ${hasPartTimeCreated ? 'time_created' : 'time_updated'}
      `);

    const sessions: ParsedSession[] = [];
    for (const row of rows) {
      try {
        const session = row as {
          id: string;
          project_id: string;
          directory: string;
          model: string | null;
          cost: number;
          parent_id: string | null;
          time_updated: number;
          title?: string | null;
          slug?: string;
          time_created?: number;
        };

        const sessionId = session.id;
        if (seen?.has(sessionId)) continue;
        const directory = session.directory;
        const projectId = deriveProjectKey(directory, sourceId, session.project_id);

        const msgRows = msgStmt.all(sessionId);

        const messages: SessionMessage[] = [];
        const logEntries: RawLogEntry[] = [];
        const toolCallEntries: ToolCallEntry[] = [];
        const fileChanges: FileChangeEntry[] = [];
        let firstTimestamp = 0;
        let lastTimestamp = 0;
        let firstUserText = '';

        for (const msgRow of msgRows) {
          // Use time_created if available, otherwise fall back to time_updated
          const msgTime = msgRow.time_created || msgRow.time_updated;

          if (!firstTimestamp) firstTimestamp = msgTime;
          lastTimestamp = msgTime;

          const msgData = readObject<MessageData>(msgRow.data);
          const msgRole = msgRow.type ?? (msgData?.role === 'user' ? 'user' : 'assistant');
          const parts: MessagePart[] = [];
          const partRows = partStmt?.all({ message: msgRow.id, session: sessionId }) ?? [];
          for (const partRow of partRows) {
            const part = readObject<MessagePart>(partRow.data);
            if (!part) continue;
            if (partRow.call_id != null) part.callID = partRow.call_id;
            parts.push(part);
          }
          // Split v2 parts precede any remaining inline assistant content.
          if (v2 && msgRole === 'assistant' && Array.isArray(msgData?.content)) {
            for (const part of msgData.content) {
              if (part && typeof part === 'object' && 'type' in part) parts.push(part as MessagePart);
            }
          }

          // Build content for SessionMessage
          const contentBlocks: ContentBlock[] = [];
          let contentString = v2 && msgRole === 'user' && typeof msgData?.text === 'string'
            ? msgData.text
            : '';
          if (contentString) contentBlocks.push({ type: 'text', text: contentString });
          let isTextOnly = true;
          const messageToolNames: string[] = [];

          for (const part of parts) {
            if (part.type === 'text' && typeof part.text === 'string' && part.text) {
              contentString += (contentString ? '\n' : '') + part.text;
              contentBlocks.push({ type: 'text', text: part.text });
            } else if (v2 && part.type === 'reasoning' && typeof part.text === 'string' && part.text) {
              isTextOnly = false;
              contentBlocks.push({ type: 'thinking', text: part.text });
            } else if (part.type === 'tool') {
              isTextOnly = false;
              const toolName = part.tool ?? part.name ?? 'unknown';
              const toolUseId = part.callID ?? part.id ?? '';
              messageToolNames.push(toolName);

              // Parse input from state
              let input: unknown = {};
              if (part.state) {
                // state is already a parsed object (not a JSON string)
                const state = part.state;
                input = state['input'] ?? state;
              }

              // Build ToolCallEntry
              const toolEntry: ToolCallEntry = {
                toolUseId,
                toolName,
                input,
                timestamp: timestampFromMs(msgTime),
              };

              const output = part.state && readToolOutput(part.state);
              if (output) {
                toolEntry.output = output;
              }

              toolCallEntries.push(toolEntry);

              // Build ContentBlock for tool use
              contentBlocks.push({
                type: 'tool_use',
                id: toolUseId,
                name: toolName,
                input,
              });

              // Check if this tool is a file operation
              if (FILE_TOOLS[toolName]) {
                let filePath = '';
                if (typeof input === 'object' && input !== null) {
                  const inp = input as Record<string, unknown>;
                  filePath = inp['file_path'] as string ?? inp['filePath'] as string ?? inp['path'] as string ?? '';
                }
                if (filePath) {
                  fileChanges.push({
                    filePath,
                    operation: FILE_TOOLS[toolName],
                    timestamp: timestampFromMs(msgTime),
                    toolUseId,
                  });
                }
              }
            }
          }

          if (!firstUserText && msgRole === 'user') firstUserText = contentString.trim();
          messages.push({
            uuid: msgRow.id,
            type: msgRole,
            timestamp: timestampFromMs(msgTime),
            content: isTextOnly ? contentString : contentBlocks,
          });

          logEntries.push({
            lineNumber: logEntries.length + 1,
            type: msgRole,
            uuid: msgRow.id,
            timestamp: timestampFromMs(msgTime),
            summary: summarizeMessage(isTextOnly, contentString, messageToolNames),
          });
        }

        // Compute cost breakdown
        const costBreakdown = buildCostBreakdown(toolCallEntries, session.cost);

        // Derive status from time_updated
        const status = deriveStatus(session.time_updated);

        // Determine if subagent
        const isSubagent = session.parent_id != null;
        const parentSessionId = session.parent_id ?? undefined;

        const lastActivityAt = timestampFromMs(session.time_updated);
        const startedAt = firstTimestamp > 0 ? timestampFromMs(firstTimestamp) : lastActivityAt;
        const durationMs = firstTimestamp > 0 && lastTimestamp > 0
          ? lastTimestamp - firstTimestamp
          : 0;

        sessions.push({
          id: sessionId,
          sourceId,
          projectId,
          filePath: dbPath,
          slug: v2 ? session.slug ?? '' : '',
          title: session.title || (firstUserText ? truncate(firstUserText, 60) : '(untitled)'),
          status,
          turnCount: messages.filter(m => m.type === 'user').length,
          costUsd: session.cost,
          model: session.model === null ? 'unknown' : parseModel(session.model),
          startedAt,
          lastActivityAt,
          durationMs,
          cwd: directory,
          messages,
          logEntries,
          toolCalls: toolCallEntries,
          fileChanges,
          costBreakdown,
          hookEvents: [],
          permissionEvents: [],
          subagents: [],
          parentSessionId,
          isSubagent,
          recaps: [],
        });
      } catch (err) {
        console.error(`Failed to parse session row:`, err);
        // Skip malformed session rows without crashing
        continue;
      }
    }

    return sessions;
  };

  try {
    return db.transaction(() => {
      if (!columnExists(db, 'session_v2', 'id')) return readSessions(false);

      const current = readSessions(true);
      if (!columnExists(db, 'session', 'id')) return current;

      const seen = new Set(current.map(session => session.id));
      return [...current, ...readSessions(false, seen)];
    })();
  } finally {
    db.close();
  }
}
