import { useState } from 'react'
import { useParams, Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { generateAiReport, getIncident, getInvestigation, getRcaHistory, getSimilarIncidents, getTopologyGraph, reopenIncident, resolveIncident, startInvestigation } from '../api/client'
import { TopologyMap } from '../components/TopologyMap'

function formatDateTime(value: string | null) {
  return value ? new Date(value).toLocaleString('ja-JP') : '-'
}

function confidenceLabel(value: number | null) {
  if (value === null) return { text: '-', cls: 'bg-gray-100 text-gray-500' }
  if (value >= 0.75) return { text: `High ${Math.round(value * 100)}%`, cls: 'bg-emerald-100 text-emerald-700' }
  if (value >= 0.45) return { text: `Medium ${Math.round(value * 100)}%`, cls: 'bg-amber-100 text-amber-700' }
  return { text: `Low ${Math.round(value * 100)}%`, cls: 'bg-gray-100 text-gray-600' }
}

function scoreEvidenceLabel(evidence: { source: string; summary: string }) {
  if (evidence.source !== 'hypothesis-score') return { title: evidence.source, summary: evidence.summary }

  const [component, ...detailParts] = evidence.summary.split(': ')
  const detail = detailParts.join(': ')
  const labels: Record<string, { title: string; summary: string }> = {
    coverage: { title: '観測カバー率', summary: detail.replace(/explains (\d+) of (\d+) observation\(s\)/, '$2 件中 $1 件の観測を説明') },
    specificity: { title: '原因候補の具体性', summary: '装置全体より、インターフェースやリンクなど具体的な候補を優先します' },
    direct_evidence: { title: '直接証拠', summary: detail.replace(/(\d+) confidence-weighted directly observed hit\(s\)/, '候補自身を直接観測した証拠: $1 件') },
    evidence_strength: { title: '観測の信頼度', summary: detail.replace(/average observation confidence ([\d.]+)/, '観測信頼度の平均: $1') },
    silent_peer: { title: 'サイレント障害の証拠', summary: '複数の装置が同じ相手装置の停止を報告した場合に加点します' },
    temporal_fit: { title: '時系列の整合性', summary: '原因に近い観測が、影響を示す観測より後にならない場合に加点します' },
    contradiction: { title: '矛盾する証拠', summary: '復旧を示す観測がある場合に減点します' },
    redundancy: { title: '冗長性の影響', summary: '冗長経路が一部残っている場合、広い範囲の装置障害候補を減点します' },
    link_coherence: { title: '物理リンクの整合性', summary: detail === 'not applicable' ? 'この候補には適用されません' : '同一物理リンクで複数の観測を説明できるため加点します' },
    topology_distance: { title: 'トポロジー距離', summary: detail.replace(/average topology distance ([\d.]+)/, '原因候補から観測対象までの平均距離: $1') },
  }
  return labels[component] ?? { title: component, summary: detail }
}

function scoreEvidenceValue(evidence: { source: string; summary: string; weight: number }) {
  if (evidence.source === 'hypothesis-score' && evidence.summary.startsWith('coverage:')) {
    return `${Math.round(evidence.weight)} 点（カバー率 ${Math.round(evidence.weight)}%）`
  }
  return `${evidence.weight >= 0 ? '+' : ''}${evidence.weight.toFixed(evidence.weight % 1 === 0 ? 0 : 1)} 点`
}

export function IncidentDetail() {
  const { id } = useParams<{ id: string }>()
  const queryClient = useQueryClient()

  const { data: incident, isLoading } = useQuery({
    queryKey: ['incident', id],
    queryFn: () => getIncident(id!),
    enabled: !!id,
  })

  const { data: topoGraph } = useQuery({
    queryKey: ['topology-graph'],
    queryFn: getTopologyGraph,
    staleTime: 60_000,
  })

  const { data: similarData } = useQuery({
    queryKey: ['similar-incidents', id],
    queryFn: () => getSimilarIncidents(id!),
    enabled: !!id,
  })

  const { data: rcaHistory } = useQuery({
    queryKey: ['rca-history', id],
    queryFn: () => getRcaHistory(id!),
    enabled: !!id,
  })

  const resolve = useMutation({
    mutationFn: () => resolveIncident(id!),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['incident', id] }),
  })

  const reopen = useMutation({
    mutationFn: () => reopenIncident(id!),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['incident', id] }),
  })

  const [aiReport, setAiReport] = useState<string | null>(null)
  const { mutate: requestReport, isPending: isReporting, error: reportError } = useMutation({
    mutationFn: () => generateAiReport(id!),
    onSuccess: (data) => setAiReport(data.report),
  })

  const { mutate: triggerInvestigation, isPending: isStarting, error: startInvestigationError } = useMutation({
    mutationFn: () => startInvestigation(id!),
    onSuccess: (data) => queryClient.invalidateQueries({ queryKey: ['investigation', data.incident_id] }),
  })
  const { data: investigationReport, error: investigationError } = useQuery({
    queryKey: ['investigation', id],
    queryFn: () => getInvestigation(id!),
    enabled: !!id,
    retry: false,
    refetchInterval: (query) =>
      query.state.status !== 'error' && query.state.data?.status === 'running' ? 3000 : false,
  })

  if (isLoading) return <div className="p-4 text-gray-500">読み込み中…</div>
  if (!incident) return <div className="p-4 text-red-500">インシデントが見つかりません</div>

  const stateBadge = (() => {
    if (incident.condition === 'RECOVERED') return { label: '復旧済', cls: 'bg-emerald-100 text-emerald-700' }
    if (incident.condition === 'RECOVERING') return { label: '復旧確認中', cls: 'bg-sky-100 text-sky-700' }
    if (incident.condition === 'DEGRADED') return { label: '部分復旧', cls: 'bg-yellow-100 text-yellow-700' }
    if (incident.status === 'CLOSED' || incident.status === 'RESOLVED') return { label: 'クローズ済', cls: 'bg-gray-200 text-gray-600' }
    if (incident.recurrence_count > 0)  return { label: `再発 (${incident.recurrence_count + 1}回目)`, cls: 'bg-orange-100 text-orange-700' }
    return { label: '新規発生', cls: 'bg-red-100 text-red-700' }
  })()

  const lifecycleItems = [
    { label: '発生', value: incident.created_at, tone: 'bg-red-500' },
    { label: '最終障害', value: incident.last_fault_at, tone: 'bg-orange-500' },
    { label: '最終復旧シグナル', value: incident.last_recovery_at, tone: 'bg-emerald-500' },
  ].filter((item) => item.value)
  const rca = incident.rca_explanation
  const primaryRca = rca.primary_candidate
  const rcaConfidence = confidenceLabel(rca.confidence)
  const impactObjects = rca.impact_objects

  return (
    <div className="mx-auto max-w-7xl p-4">
      <Link to="/incidents" className="text-sm text-blue-500 hover:underline">
        ← インシデント一覧
      </Link>

      <div className="mt-2 flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold text-gray-800">{incident.incident_id}</h1>
        <span className={`rounded-full px-3 py-0.5 text-sm font-medium ${stateBadge.cls}`}>
          {stateBadge.label}
        </span>
        {incident.status === 'OPEN' && (
          <button
            onClick={() => resolve.mutate()}
            disabled={resolve.isPending}
            className="rounded border border-emerald-300 px-3 py-1.5 text-sm font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
          >
            {resolve.isPending ? '処理中…' : '解決済みにする'}
          </button>
        )}
        {(incident.status === 'CLOSED' || incident.status === 'RESOLVED') && (
          <button
            onClick={() => reopen.mutate()}
            disabled={reopen.isPending}
            className="rounded border border-blue-300 px-3 py-1.5 text-sm font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50"
          >
            {reopen.isPending ? '処理中…' : '未解決に戻す'}
          </button>
        )}
      </div>
      {resolve.isError && <p className="mt-2 text-sm text-red-500">解決処理に失敗しました</p>}
      {reopen.isError && <p className="mt-2 text-sm text-red-500">再オープン処理に失敗しました</p>}

      {/* 概要カード */}
      <div className="mt-4 grid grid-cols-2 gap-3">
        <div className="rounded-lg border bg-white p-3 shadow-sm">
          <p className="text-xs text-gray-400">根本原因オブジェクト</p>
          <p className="mt-0.5 font-semibold text-red-600">{incident.root_cause_object ?? incident.root_cause_node}</p>
        </div>
        <div className="rounded-lg border bg-white p-3 shadow-sm">
          <p className="text-xs text-gray-400">発生時刻</p>
          <p className="mt-0.5 font-semibold text-gray-800">
            {formatDateTime(incident.created_at)}
          </p>
        </div>
        <div className="rounded-lg border bg-white p-3 shadow-sm">
          <p className="text-xs text-gray-400">現在状態</p>
          <p className="mt-0.5 font-semibold text-gray-800">{incident.condition}</p>
        </div>
        <div className="col-span-2 rounded-lg border bg-white p-3 shadow-sm">
          <p className="text-xs text-gray-400">主イベント</p>
          <code className="mt-0.5 block text-sm text-gray-800">{incident.primary_event}</code>
        </div>
      </div>

      {/* 状態遷移タイムライン */}
      <div className="mt-4 rounded-lg border bg-white p-4 shadow-sm">
        <h2 className="text-base font-semibold text-gray-700">状態遷移</h2>
        <ol className="mt-3 space-y-3">
          {lifecycleItems.map((item) => (
            <li key={item.label} className="flex gap-3">
              <span className={`mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${item.tone}`} />
              <div>
                <p className="text-sm font-medium text-gray-700">{item.label}</p>
                <p className="text-xs text-gray-500">{formatDateTime(item.value)}</p>
              </div>
            </li>
          ))}
        </ol>
        {incident.recovery_evidence.length > 0 && (
          <div className="mt-4 border-t pt-3">
            <p className="text-xs font-semibold text-gray-500">復旧証跡</p>
            <div className="mt-2 space-y-1">
              {incident.recovery_evidence.map((evidence, index) => (
                <code key={`${index}-${evidence}`} className="block rounded bg-emerald-50 px-2 py-1 text-xs text-emerald-800">
                  {evidence}
                </code>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 二次影響ノード */}
      {(incident.parent_incident_id || incident.child_incident_ids.length > 0) && (
        <div className="mt-4 rounded-lg border bg-white p-3 shadow-sm">
          <p className="mb-2 text-xs text-gray-400">関連インシデント</p>
          <div className="space-y-2 text-sm">
            {incident.parent_incident_id && (
              <p>
                <span className="font-medium text-gray-600">親:</span>{' '}
                <Link to={`/incidents/${incident.parent_incident_id}`} className="text-blue-600 hover:underline">
                  {incident.parent_incident_id}
                </Link>
              </p>
            )}
            {incident.child_incident_ids.length > 0 && (
              <div>
                <p className="font-medium text-gray-600">子インシデント</p>
                <div className="mt-1 flex flex-wrap gap-2">
                  {incident.child_incident_ids.map((childId) => (
                    <Link key={childId} to={`/incidents/${childId}`} className="rounded bg-blue-50 px-2 py-0.5 text-blue-700 hover:bg-blue-100">
                      {childId}
                    </Link>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {incident.secondary_nodes.length > 0 && (
        <div className="mt-4 rounded-lg border bg-white p-3 shadow-sm">
          <p className="mb-2 text-xs text-gray-400">
            二次影響ノード ({incident.secondary_nodes.length})
          </p>
          <div className="flex flex-wrap gap-2">
            {incident.secondary_nodes.map((n) => (
              <span key={n} className="rounded bg-yellow-100 px-2 py-0.5 text-sm text-yellow-800">
                {n}
              </span>
            ))}
          </div>
        </div>
      )}

      {impactObjects.length > 0 && (
        <div className="mt-4 rounded-lg border bg-white p-3 shadow-sm">
          <p className="mb-2 text-xs text-gray-400">
            影響オブジェクト ({impactObjects.length})
          </p>
          <div className="flex flex-wrap gap-2">
            {impactObjects.map((objectId) => (
              <span key={objectId} className="rounded bg-sky-100 px-2 py-0.5 text-sm text-sky-800">
                {objectId}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* RCA */}
      <div className="mt-4 rounded-lg border bg-white p-4 shadow-sm">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-gray-700">RCA 判定根拠</h2>
          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${rcaConfidence.cls}`}>
            {rcaConfidence.text}
          </span>
        </div>
        {primaryRca ? (
          <div className="mt-3 space-y-3">
            <div className="rounded border bg-gray-50 p-3">
              <p className="text-xs text-gray-400">RCA最有力ノード候補</p>
              <p className="mt-0.5 font-semibold text-gray-800">{primaryRca.node_id}</p>
              <p className="mt-1 text-xs text-gray-500">
                根本原因オブジェクトを構成・代表する装置ノードです。
              </p>
              {incident.root_cause_object && (
                <p className="mt-1 text-xs text-gray-500">
                  選定済みオブジェクト: <span className="font-mono">{incident.root_cause_object}</span>
                </p>
              )}
            </div>
            {primaryRca.evidences.length > 0 && (
              <div>
                <p className="text-xs font-semibold text-gray-500">判断根拠</p>
                <ul className="mt-2 space-y-2">
                  {primaryRca.evidences.map((evidence, index) => (
                    <li key={`${evidence.source}-${index}`} className="rounded border p-3 text-sm text-gray-700">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium">{scoreEvidenceLabel(evidence).title}</span>
                        <span className="text-xs text-gray-400">{scoreEvidenceValue(evidence)}</span>
                      </div>
                      <p className="mt-1 text-xs text-gray-600">{scoreEvidenceLabel(evidence).summary}</p>
                      {evidence.related_nodes.length > 0 && (
                        <p className="mt-1 text-xs text-gray-400">関連ノード: {evidence.related_nodes.join(', ')}</p>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {rca.alternative_candidates.length > 0 && (
              <div className="border-t pt-3">
                <p className="text-xs font-semibold text-gray-500">代替候補</p>
                <div className="mt-2 space-y-2">
                  {rca.alternative_candidates.map((candidate) => (
                    <div key={candidate.node_id} className="rounded bg-gray-50 px-3 py-2 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-gray-700">{candidate.node_id}</span>
                        <span className="text-xs text-gray-500">{Math.round(candidate.confidence * 100)}%</span>
                      </div>
                      {candidate.alternative_reason && <p className="mt-1 text-xs text-gray-500">{candidate.alternative_reason}</p>}
                    </div>
                  ))}
                </div>
              </div>
            )}
            {rcaHistory && rcaHistory.evaluations.length > 0 && (
              <details className="rounded border">
                <summary className="cursor-pointer select-none px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50">
                  RCA 再評価履歴 ({rcaHistory.total} 件)
                </summary>
                <div className="divide-y">
                  {rcaHistory.evaluations.map((record) => (
                    <div key={record.evaluation_id} className="p-3 text-xs text-gray-600">
                      <p><span className="font-medium text-gray-700">{formatDateTime(record.evaluated_at)}</span> / {record.reason}</p>
                      <p className="mt-1">confidence: {Math.round((record.explanation.confidence ?? 0) * 100)}%</p>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </div>
        ) : (
          <p className="mt-3 text-sm text-gray-400">RCA 判定根拠はまだありません。</p>
        )}
      </div>

      {/* トポロジービュー */}
      {topoGraph && (
        <div className="mt-4 rounded-lg border bg-white p-4 shadow-sm">
          <h2 className="mb-3 text-base font-semibold text-gray-700">トポロジービュー</h2>
          <TopologyMap
            elements={topoGraph.elements}
            rootCauseNode={incident.root_cause_node}
            secondaryNodes={incident.secondary_nodes}
          />
          <div className="mt-3 flex gap-4 text-xs text-gray-600">
            <span className="flex items-center gap-1">
              <span className="inline-block h-3 w-3 rounded-full bg-red-400" /> 根本原因
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block h-3 w-3 rounded-full bg-yellow-400" /> 二次影響
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block h-3 w-3 rounded-full bg-blue-300" /> 正常
            </span>
          </div>
        </div>
      )}

      {/* 元SYSLOGログ */}
      {incident.raw_logs.length > 0 && (
        <div className="mt-4 rounded-lg border bg-white p-4 shadow-sm">
          <h2 className="mb-3 text-base font-semibold text-gray-700">
            元SYSLOGログ ({incident.raw_logs.length}件)
          </h2>
          <div className="max-h-64 overflow-y-auto rounded bg-gray-900 p-3">
            {incident.raw_logs.map((log, i) => (
              <p key={i} className="font-mono text-xs leading-5 text-green-400">
                {log}
              </p>
            ))}
          </div>
        </div>
      )}

      {/* AI 障害レポート */}
      <div className="mt-4 rounded-lg border bg-white p-4 shadow-sm">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-700">AI 障害レポート</h2>
          <button
            onClick={() => requestReport()}
            disabled={isReporting}
            className="rounded bg-violet-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-violet-700 disabled:opacity-50"
          >
            {isReporting ? '生成中…' : aiReport ? '再生成' : 'AI レポートを生成'}
          </button>
        </div>

        {reportError && (
          <p className="mt-3 text-sm text-red-600">
            エラー: {(reportError as Error).message}
          </p>
        )}

        {isReporting && !aiReport && (
          <div className="mt-4 space-y-2 animate-pulse">
            <div className="h-3 rounded bg-gray-200" />
            <div className="h-3 w-5/6 rounded bg-gray-200" />
            <div className="h-3 rounded bg-gray-200" />
            <div className="h-3 w-4/6 rounded bg-gray-200" />
          </div>
        )}

        {aiReport ? (
          <div className="mt-3 rounded bg-gray-50 p-4 text-sm leading-relaxed text-gray-800">
            {aiReport.split('\n').map((line, i) => (
              <p key={i} className={line.startsWith('#') ? 'mt-3 font-semibold' : 'mt-1'}>
                {line.split(/(\*\*[^*]+\*\*)/).map((seg, j) =>
                  seg.startsWith('**') && seg.endsWith('**')
                    ? <strong key={j}>{seg.slice(2, -2)}</strong>
                    : <span key={j}>{seg}</span>
                )}
              </p>
            ))}
          </div>
        ) : (
          !isReporting && !reportError && (
            <p className="mt-3 text-sm text-gray-400">
              ボタンをクリックすると AI が障害の原因と対応策をレポートします。
            </p>
          )
        )}
      </div>

      {/* 装置調査 */}
      <div className="mt-4 rounded-lg border bg-white p-4 shadow-sm">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-700">装置調査 (pyATS)</h2>
          <button
            onClick={() => triggerInvestigation()}
            disabled={isStarting || investigationReport?.status === 'running'}
            className="rounded bg-teal-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-teal-700 disabled:opacity-50"
          >
            {investigationReport?.status === 'running'
              ? '調査中…'
              : isStarting
              ? '開始中…'
              : investigationReport?.status === 'completed'
              ? '再調査'
              : '調査を開始'}
          </button>
        </div>

        {startInvestigationError && (
          <p className="mt-3 text-sm text-red-600">
            調査の開始に失敗しました: {startInvestigationError.message}
          </p>
        )}

        {investigationError && (
          <p className="mt-3 text-sm text-red-600">
            調査結果の取得に失敗しました: {investigationError.message}
          </p>
        )}

        {investigationReport === null && !investigationError && !startInvestigationError && (
          <p className="mt-3 text-sm text-gray-400">
            ボタンをクリックすると LLM エージェントが実機に SSH 接続して状態を収集します。
          </p>
        )}

        {investigationReport?.status === 'running' && (
          <div className="mt-4 space-y-2 animate-pulse">
            <div className="h-3 rounded bg-gray-200" />
            <div className="h-3 w-5/6 rounded bg-gray-200" />
            <div className="h-3 rounded bg-gray-200" />
          </div>
        )}

        {(investigationReport?.status === 'failed' || investigationReport?.status === 'interrupted') && (
          <p className="mt-3 text-sm text-red-600">
            {investigationReport.status === 'interrupted' ? '中断: ' : 'エラー: '}{investigationReport.error ?? '不明なエラー'}
          </p>
        )}

        {investigationReport?.status === 'completed' && (
          <div className="mt-3 space-y-3">
            <div className="rounded bg-gray-50 p-4 text-sm leading-relaxed text-gray-800">
              {investigationReport.summary.split('\n').map((line, i) => (
                <p key={i} className={line.startsWith('#') ? 'mt-3 font-semibold' : 'mt-1'}>
                  {line.split(/(\*\*[^*]+\*\*)/).map((seg, j) =>
                    seg.startsWith('**') && seg.endsWith('**')
                      ? <strong key={j}>{seg.slice(2, -2)}</strong>
                      : <span key={j}>{seg}</span>
                  )}
                </p>
              ))}
            </div>

            {investigationReport.commands.length > 0 && (
              <details className="rounded border">
                <summary className="cursor-pointer select-none px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50">
                  実行コマンド ({investigationReport.commands.length} 件)
                </summary>
                <div className="divide-y">
                  {investigationReport.commands.map((cmd, i) => (
                    <div key={i} className="p-3">
                      <p className="text-xs text-gray-500">
                        <span className="font-semibold text-gray-700">{cmd.device_id}</span>
                        {' '}&gt; <code>{cmd.command}</code>
                      </p>
                      {cmd.error
                        ? <p className="mt-1 text-xs text-red-500">{cmd.error}</p>
                        : (
                          <pre className="mt-1 max-h-40 overflow-y-auto rounded bg-gray-900 p-2 font-mono text-xs leading-4 text-green-400 whitespace-pre-wrap">
                            {cmd.output}
                          </pre>
                        )}
                    </div>
                  ))}
                </div>
              </details>
            )}
          </div>
        )}
      </div>

      {/* 類似インシデント */}
      {similarData && (
        <div className="mt-4 rounded-lg border bg-white p-4 shadow-sm">
          <div className="flex items-center gap-2 mb-3">
            <h2 className="text-base font-semibold text-gray-700">類似インシデント</h2>
            <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-500">
              {similarData.source === 'rag' ? 'AI 類似検索' : '同一根本原因'}
            </span>
          </div>
          {similarData.incidents.length === 0 ? (
            <p className="text-sm text-gray-400">該当なし</p>
          ) : (
            <ul className="space-y-2">
              {similarData.incidents.map((s) => (
                <li key={s.incident_id}>
                  <Link
                    to={`/incidents/${encodeURIComponent(s.incident_id)}`}
                    className="flex items-start gap-3 rounded-lg border p-3 hover:bg-gray-50 transition-colors"
                  >
                    <span
                      className={`mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${
                        s.status === 'OPEN'
                          ? 'bg-red-100 text-red-700'
                          : 'bg-gray-200 text-gray-600'
                      }`}
                    >
                      {s.status}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-gray-800">{s.incident_id}</p>
                      <p className="text-xs text-gray-500">
                        根本原因: {s.root_cause_node} &nbsp;·&nbsp;
                        {new Date(s.created_at).toLocaleString('ja-JP')}
                      </p>
                      <code className="mt-0.5 block truncate text-xs text-gray-600">{s.primary_event}</code>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
