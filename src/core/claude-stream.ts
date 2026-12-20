import type { AgentUsage } from './agent-adapter.js';
import { t } from './i18n.js';

function truncateText(value: string, maxLen = 110): string {
  const singleLine = value.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 3)}...`;
}

function formatClaudeToolUse(
  name: string,
  toolInput: Record<string, unknown> | undefined
): string {
  const inp = toolInput ?? {};
  const filePath =
    typeof inp.file_path === 'string'
      ? inp.file_path
      : typeof inp.path === 'string'
        ? inp.path
        : undefined;

  switch (name) {
    case 'Read':
    case 'read_file':
      return filePath ? t(`Lendo arquivo: {filePath}`, { filePath: filePath }) : t(`Lendo arquivo ({name})`, { name: name });
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
    case 'write_file':
    case 'edit_file':
      return filePath
        ? t(`Escrevendo/Editando arquivo: {filePath}`, { filePath: filePath })
        : t(`Editando arquivo ({name})`, { name: name });
    case 'Glob':
    case 'LS':
    case 'ListDir': {
      const target =
        typeof inp.pattern === 'string'
          ? inp.pattern
          : filePath ?? '.';
      return t(`Listando arquivos/diretório: {target}`, { target: target });
    }
    case 'Grep': {
      const pattern = typeof inp.pattern === 'string' ? inp.pattern : '...';
      return filePath
        ? `Buscando "${pattern}" em ${filePath}`
        : `Buscando "${pattern}"`;
    }
    case 'Bash':
    case 'PowerShell': {
      const cmd = typeof inp.command === 'string' ? truncateText(inp.command, 90) : '';
      return cmd ? `Executando comando: ${cmd}` : `Executando shell (${name})`;
    }
    case 'Task':
    case 'Agent': {
      const desc =
        typeof inp.description === 'string'
          ? truncateText(inp.description, 80)
          : typeof inp.subagent_type === 'string'
            ? inp.subagent_type
            : '';
      return desc ? `Delegando subtarefa: ${desc}` : 'Delegando subtarefa';
    }
    default: {
      const preview = Object.keys(inp).length > 0 ? truncateText(JSON.stringify(inp), 80) : '';
      return preview ? `Ferramenta ${name}: ${preview}` : `Ferramenta ${name}`;
    }
  }
}

/** Reads `claude -p --output-format stream-json`: readable progress lines, clean output, usage and model. */
export class ClaudeStreamJsonProcessor {
  private readonly assistantTextParts: string[] = [];
  private finalResultText: string | null = null;
  private hasParsedJsonEvents = false;
  detectedModel: string | undefined;
  usage: AgentUsage | undefined;
  private readonly fallbackLines: string[] = [];

  constructor(
    private readonly verbose: boolean,
    private readonly writeLine: (formatted: string) => void
  ) {}

  processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    if (this.verbose) {
      this.writeLine(`  │ [claude:raw] ${trimmed}`);
    }

    let event: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.fallbackLines.push(line);
        if (!this.verbose) {
          this.writeLine(`  │ [claude] ${line}`);
        }
        return;
      }
      event = parsed as Record<string, unknown>;
      this.hasParsedJsonEvents = true;
    } catch {
      this.fallbackLines.push(line);
      if (!this.verbose) {
        this.writeLine(`  │ [claude] ${line}`);
      }
      return;
    }

    const eventType = event.type;
    if (eventType === 'system' && event.subtype === 'init') {
      if (typeof event.model === 'string' && event.model.trim()) {
        this.detectedModel = event.model.trim();
      }
      const detectedModel = this.detectedModel ?? 'desconhecido';
      this.writeLine(t(`  │ [claude] Sessão iniciada (modelo ativo: {detectedModel})`, { detectedModel: detectedModel }));
      return;
    }

    if (eventType === 'assistant') {
      const message = event.message as Record<string, unknown> | undefined;
      const content = Array.isArray(message?.content) ? message.content : [];
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const block = rawBlock as Record<string, unknown>;

        if (block.type === 'tool_use') {
          const toolName = typeof block.name === 'string' ? block.name : 'Tool';
          const toolInput =
            block.input && typeof block.input === 'object'
              ? (block.input as Record<string, unknown>)
              : undefined;
          this.writeLine(`  │ [claude] ⚙ ${formatClaudeToolUse(toolName, toolInput)}`);
        } else if (block.type === 'text' && typeof block.text === 'string') {
          const text = block.text;
          if (text.trim().length > 0) {
            this.assistantTextParts.push(text);
            for (const textLine of text.split(/\r?\n/)) {
              if (textLine.trim().length > 0) {
                this.writeLine(`  │ [claude] ${textLine}`);
              }
            }
          }
        } else if (
          block.type === 'thinking' &&
          this.verbose &&
          typeof block.thinking === 'string' &&
          block.thinking.trim().length > 0
        ) {
          this.writeLine(
            `  │ [claude:thinking] ${truncateText(block.thinking, 140)}`
          );
        }
      }
      return;
    }

    if (eventType === 'user') {
      const message = event.message as Record<string, unknown> | undefined;
      const content = Array.isArray(message?.content) ? message.content : [];
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === 'tool_result') {
          const isError = block.is_error === true;
          const preview =
            typeof block.content === 'string'
              ? truncateText(block.content, 120)
              : '';
          if (isError) {
            this.writeLine(
              t(`  │ [claude] ⚠ Erro na ferramenta{v}`, { v: preview ? `: ${preview}` : '' })
            );
          } else if (this.verbose && preview) {
            this.writeLine(`  │ [claude:tool_result] ${preview}`);
          }
        }
      }
      return;
    }

    if (eventType === 'result') {
      const u = event.usage as Record<string, unknown> | undefined;
      if (u && typeof u === 'object') {
        const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
        this.usage = {
          inputTokens: num(u.input_tokens) + num(u.cache_creation_input_tokens),
          outputTokens: num(u.output_tokens),
          cacheReadTokens: num(u.cache_read_input_tokens),
          ...(typeof event.total_cost_usd === 'number' ? { costUsd: event.total_cost_usd } : {}),
        };
      }
      if (typeof event.result === 'string' && event.result.trim().length > 0) {
        this.finalResultText = event.result;
      }
      const durationMs =
        typeof event.duration_ms === 'number' ? `${event.duration_ms}ms` : null;
      const isError = event.is_error === true;
      const statusIcon = isError ? '✗' : '✓';
      const statusLabel = isError ? t('Finalizado com erro') : t('Concluído');
      this.writeLine(
        `  │ [claude] ${statusIcon} ${statusLabel}${durationMs ? ` em ${durationMs}` : ''}`
      );
    }
  }

  getCleanOutput(rawStdout: string): string {
    if (!this.hasParsedJsonEvents) {
      return rawStdout;
    }
    if (this.assistantTextParts.length > 0) {
      return this.assistantTextParts.join('\n');
    }
    if (this.finalResultText !== null) {
      return this.finalResultText;
    }
    if (this.fallbackLines.length > 0) {
      return this.fallbackLines.join('\n');
    }
    return rawStdout;
  }
}
