import { useMemo, useState } from 'react';
import {
  ADAPTER_SAMPLES,
  ADAPTER_SOURCE_LABELS,
  ADAPTER_SOURCES,
  mapAdapterPayload,
} from '../../shared/adapters';
import type { AdapterSource } from '../../shared/adapters';
import { safeJsonParse } from '../../shared/protocol';
import { STATE_LABELS } from '../../shared/view';

const CANONICAL_LABELS: Record<string, string> = {
  session_start: '会话开始',
  tool_running: '工具运行中',
  needs_attention: '需要处理',
  completed: '已完成',
  error: '出错',
  session_end: '会话结束',
};

function sampleText(source: AdapterSource): string {
  return JSON.stringify(ADAPTER_SAMPLES[source], null, 2);
}

export function buildCurlCommand(source: AdapterSource, payloadText: string): string {
  let compact = payloadText.trim();
  try {
    compact = JSON.stringify(JSON.parse(payloadText));
  } catch {
    // Keep the raw text so the user can see what would be sent.
  }
  const escaped = compact.replace(/'/g, "'\\''");
  return [
    `curl -sS -X POST "http://127.0.0.1:47831/v1/adapters/${source}" \\`,
    '  -H "Authorization: Bearer <本机令牌>" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '${escaped}'`,
  ].join('\n');
}

export function AdapterInspector() {
  const [source, setSource] = useState<AdapterSource>('claude-code');
  const [text, setText] = useState(() => sampleText('claude-code'));
  const [checkedText, setCheckedText] = useState<string | null>(null);
  const [checkedSource, setCheckedSource] = useState<AdapterSource>('claude-code');
  const [copied, setCopied] = useState<string | null>(null);

  const outcome = useMemo(() => {
    if (checkedText === null) return null;
    const parsed = safeJsonParse(checkedText);
    if (!parsed.ok) {
      return {
        kind: 'rejected' as const,
        status: 400,
        error: parsed.error,
        issues: [{ path: '$', code: parsed.error === 'Malformed JSON' ? 'type' : 'forbidden_key', message: parsed.error }],
      };
    }
    const mapped = mapAdapterPayload(checkedSource, parsed.value);
    if (!mapped.ok) return { kind: 'rejected' as const, status: 400, error: mapped.error, issues: mapped.issues };
    if (mapped.status === 'ignored') return { kind: 'ignored' as const, status: 202, reason: mapped.reason };
    return { kind: 'mapped' as const, status: 200, canonical: mapped.canonical, state: mapped.event.state, wire: mapped.wire };
  }, [checkedText, checkedSource]);

  const curl = buildCurlCommand(source, text);

  const copy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(`${label}已复制`);
    } catch {
      setCopied('剪贴板不可用，请手动复制下方命令');
    }
  };

  return (
    <section className="adapter-inspector" aria-label="接入适配器与协议检查器" data-testid="adapter-inspector">
      <div className="adapter-heading">
        <h2>接入适配器与协议检查器</h2>
        <span>v0.3.0 · 本地计算，不发网络请求</span>
      </div>
      <div className="adapter-presets" role="tablist" aria-label="Agent 预设">
        {ADAPTER_SOURCES.map((item) => (
          <button
            key={item}
            role="tab"
            aria-selected={source === item}
            className={`sim-button ${source === item ? 'is-active' : ''}`}
            data-testid={`adapter-preset-${item}`}
            onClick={() => {
              setSource(item);
              setText(sampleText(item));
              setCheckedText(null);
              setCopied(null);
            }}
          >
            {ADAPTER_SOURCE_LABELS[item]}
          </button>
        ))}
      </div>
      <textarea
        className="adapter-input"
        data-testid="adapter-input"
        aria-label="待检查的 Agent 事件 JSON"
        spellCheck={false}
        rows={7}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <div className="adapter-actions">
        <button
          className="sim-button"
          data-testid="adapter-load-sample"
          onClick={() => {
            setText(sampleText(source));
            setCheckedText(null);
          }}
        >
          载入样本
        </button>
        <button
          className="sim-button is-primary"
          data-testid="adapter-check"
          onClick={() => {
            setCheckedSource(source);
            setCheckedText(text);
          }}
        >
          检查映射与校验
        </button>
        <button className="sim-button" data-testid="adapter-copy-curl" onClick={() => void copy(curl, 'curl 命令')}>
          复制 curl 接入命令
        </button>
        {copied && <span className="adapter-copied" role="status" data-testid="adapter-copied">{copied}</span>}
      </div>

      {outcome && (
        <div
          className={`adapter-result adapter-result-${outcome.kind}`}
          data-testid="adapter-result"
          data-outcome={outcome.kind}
          role="status"
        >
          {outcome.kind === 'mapped' && (
            <>
              <p>
                <b>HTTP {outcome.status}</b> · 标准态 <b data-testid="adapter-canonical">{outcome.canonical}</b>
                （{CANONICAL_LABELS[outcome.canonical]}）→ 灵动岛状态 <b data-testid="adapter-state">{outcome.state}</b>
                （{STATE_LABELS[outcome.state]}）
              </p>
              <pre data-testid="adapter-wire">{JSON.stringify(outcome.wire, null, 2)}</pre>
            </>
          )}
          {outcome.kind === 'ignored' && <p><b>HTTP {outcome.status}</b> · 已忽略：{outcome.reason}</p>}
          {outcome.kind === 'rejected' && (
            <>
              <p><b>HTTP {outcome.status}</b> · 已拒绝：{outcome.error}</p>
              <ul data-testid="adapter-issues">
                {outcome.issues.map((issue, index) => (
                  <li key={`${issue.path}-${index}`}><code>{issue.path}</code> [{issue.code}] {issue.message}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}

      <details className="adapter-curl">
        <summary>查看 curl 接入命令（POST /v1/adapters/{source}）</summary>
        <pre data-testid="adapter-curl">{curl}</pre>
      </details>
    </section>
  );
}
