import React from 'react';

export interface UnifiedWorkItem {
  id: string;
  userId: string;
  userName?: string;
  workTypeId: string;
  workTypeName: string;
  unitLabel: string;
  sourceKind: 'manual' | 'auto';
  sourceLabel: string;
  quantity: number;
  creditsCalculated: number;
  creditsAwarded: number;
  status: 'Pending' | 'Approved' | 'Adjusted' | 'Rejected' | 'Auto-credited';
  statusKey: 'pending' | 'approved' | 'adjusted' | 'rejected' | 'auto_credited';
  timestamp: string;
  workDate: string;
  userNote: string | null;
  parentNote: string | null;
  reviewFlag: boolean;
  reviewReason: string | null;
  zeroCreditReason: string | null;
  canEdit: boolean;
  canCancel: boolean;
  canResubmit: boolean;
  sourceDetails?: {
    provider: string | null;
    accountId: string | null;
    accountLabel: string | null;
    accountIdentifier: string | null;
    evidence: Record<string, unknown> | null;
  };
}

const STATUS_CLASS: Record<string, string> = {
  Pending: 'bg-yellow-100 text-yellow-800',
  Approved: 'bg-green-100 text-green-800',
  Adjusted: 'bg-blue-100 text-blue-800',
  Rejected: 'bg-red-100 text-red-800',
  'Auto-credited': 'bg-emerald-100 text-emerald-800',
};

function formatDateTime(iso: string, timezone?: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, {
      timeZone: timezone,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return new Date(iso).toLocaleString();
  }
}

interface Props {
  item: UnifiedWorkItem;
  showUser?: boolean;
  timezone?: string;
  actions?: React.ReactNode;
  onEdit?: (item: UnifiedWorkItem) => void;
  onCancel?: (item: UnifiedWorkItem) => void;
  onResubmit?: (item: UnifiedWorkItem) => void;
}

export default function WorkLineItem({
  item,
  showUser,
  timezone,
  actions,
  onEdit,
  onCancel,
  onResubmit,
}: Props) {
  const isAdjusted = item.statusKey === 'adjusted';
  const isPending = item.statusKey === 'pending';
  const isRejected = item.statusKey === 'rejected';
  const showSourceDetails = Boolean(item.sourceDetails);

  return (
    <div className="bg-gray-50 rounded-lg p-3 border border-gray-100">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`text-[11px] font-semibold px-1.5 py-0.5 rounded ${
                item.sourceKind === 'manual'
                  ? 'bg-indigo-100 text-indigo-800'
                  : 'bg-sky-100 text-sky-800'
              }`}
            >
              {item.sourceLabel}
            </span>
            <span className="font-medium text-sm break-words">{item.workTypeName}</span>
            <span
              className={`text-[11px] font-semibold px-1.5 py-0.5 rounded ${
                STATUS_CLASS[item.status] ?? 'bg-gray-100 text-gray-700'
              }`}
            >
              {item.status}
            </span>
          </div>
          <p className="text-xs text-gray-500 mt-1">
            {showUser && item.userName ? `${item.userName} · ` : ''}
            {item.quantity} {item.unitLabel}
            {item.quantity === 1 ? '' : 's'} · {formatDateTime(item.timestamp, timezone)}
          </p>
          {item.workDate && (
            <p className="text-[11px] text-gray-400">Work date: {item.workDate}</p>
          )}
        </div>
        <div className="text-right shrink-0">
          {isAdjusted ? (
            <p className="text-xs text-gray-600">
              Calculated <span className="font-medium">{item.creditsCalculated}</span> ·
              Awarded <span className="font-semibold text-blue-700">{item.creditsAwarded}</span>
            </p>
          ) : isPending ? (
            <p className="text-xs text-yellow-700">
              Estimated +{item.creditsCalculated} credits (pending)
            </p>
          ) : isRejected ? (
            <p className="text-xs text-gray-500">0 awarded (calculated {item.creditsCalculated})</p>
          ) : item.creditsAwarded === 0 ? (
            <p className="text-xs font-medium text-gray-600">0 credits awarded</p>
          ) : (
            <p className="text-sm font-semibold text-green-700">+{item.creditsAwarded} credits</p>
          )}
        </div>
      </div>

      {item.reviewFlag && isPending && (
        <p className="text-xs text-orange-700 mt-1.5">
          {item.reviewReason ?? 'Waiting for parent review'}
        </p>
      )}
      {item.zeroCreditReason && (
        <p className="text-xs text-gray-600 mt-1.5">{item.zeroCreditReason}</p>
      )}
      {item.userNote && (
        <p className="text-xs text-gray-600 mt-1.5">User note: “{item.userNote}”</p>
      )}
      {(isRejected || isAdjusted) && item.parentNote && (
        <p className="text-xs text-gray-700 mt-1.5">
          <span className="font-medium">Parent note:</span> {item.parentNote}
        </p>
      )}

      {showSourceDetails && item.sourceDetails && (
        <details className="mt-2 text-xs text-gray-500">
          <summary className="cursor-pointer select-none">Parent-only source details</summary>
          <pre className="mt-1 whitespace-pre-wrap break-all bg-white rounded p-2 border border-gray-100">
            {JSON.stringify(item.sourceDetails, null, 2)}
          </pre>
        </details>
      )}

      {(actions || onEdit || onCancel || onResubmit) && (
        <div className="flex flex-wrap gap-1.5 mt-2">
          {actions}
          {onEdit && item.canEdit && (
            <button onClick={() => onEdit(item)} className="btn btn-secondary text-xs py-1">
              Edit
            </button>
          )}
          {onCancel && item.canCancel && (
            <button onClick={() => onCancel(item)} className="btn btn-secondary text-xs py-1">
              Cancel
            </button>
          )}
          {onResubmit && item.canResubmit && (
            <button onClick={() => onResubmit(item)} className="btn btn-primary text-xs py-1">
              Submit again
            </button>
          )}
        </div>
      )}
    </div>
  );
}
