"use client";
import { formatMoney } from "../gameLogic";
import { budgetStatus, type PriceState, type PurchaseSummary } from "../purchase";

// 구매 후보 UI: the per-game toggle and the summary bar under the list; the sheet is in
// PurchaseDialog. This is the site's own list - every label avoids "장바구니에 담기"/"결제" wording so
// nobody expects the games to show up in their real Steam cart.

export function CartIcon({ added = false }: { added?: boolean }) {
  return (
    <svg
      className="cartIcon"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 4h2.2l2.3 10.3a1 1 0 0 0 1 .8h9a1 1 0 0 0 1-.8L20.5 7.5H5.6" />
      <circle cx="9" cy="19.2" r="1.3" />
      <circle cx="17" cy="19.2" r="1.3" />
      {added ? <path d="M10 11l2 2 4-4" /> : <path d="M13 8.5v5M10.5 11h5" />}
    </svg>
  );
}

export function PurchaseToggle({
  added,
  onToggle,
  className,
}: {
  added: boolean;
  onToggle: () => void;
  className: string;
}) {
  const label = added ? "구매 후보에서 빼기" : "구매 후보에 담기";
  return (
    <button
      type="button"
      className={className + (added ? " added" : "")}
      aria-pressed={added}
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onToggle();
      }}
    >
      <CartIcon added={added} />
    </button>
  );
}

export const money = (cents: number, currency: string) => formatMoney(cents / 100, currency);

export const EXCLUDED_LABELS: Partial<Record<PriceState, string>> = {
  loading: "불러오는 중",
  soon: "출시 예정",
  noPrice: "가격 미확인",
  gone: "찜목록에서 빠짐",
};
export function excludedText(ex: PurchaseSummary["excluded"]): string {
  return (Object.keys(EXCLUDED_LABELS) as PriceState[])
    .filter((k) => ex[k])
    .map((k) => `${EXCLUDED_LABELS[k]} ${ex[k]}`)
    .join(" · ");
}
export const excludedCount = (ex: PurchaseSummary["excluded"]) =>
  Object.values(ex).reduce((a, b) => a + (b ?? 0), 0);

export function BudgetMeter({ usage }: { usage: number }) {
  return (
    <span className={"budgetMeter" + (usage > 100 ? " over" : "")} aria-hidden="true">
      <span style={{ width: `${Math.min(100, usage)}%` }} />
    </span>
  );
}

// Under the list, only while there's at least one candidate. The whole bar opens the sheet.
export function PurchaseBar({
  summary,
  budget,
  currency,
  unsaved,
  onOpen,
}: {
  summary: PurchaseSummary;
  budget: number | undefined;
  currency: string;
  unsaved: boolean;
  onOpen: () => void;
}) {
  const b = budgetStatus(summary.finalSum, budget);
  const skipped = excludedCount(summary.excluded);
  return (
    <div className="purchaseBar">
      <button type="button" className="purchaseBarBtn" onClick={onOpen}>
        <span className="purchaseBarIcon">
          <CartIcon />
          <span className="purchaseBadge" aria-label={`구매 후보 ${summary.total}개`}>
            {summary.total}
          </span>
        </span>
        <span className="purchaseBarText">
          <span className="purchaseBarLabel">
            구매 후보{" "}
            <span className="purchaseBarSel">
              선택 {summary.selected}/{summary.total}
            </span>
          </span>
          <strong className="purchaseBarSum">{money(summary.finalSum, currency)}</strong>
          {skipped > 0 && <span className="purchaseBarSkip">{skipped}개 제외</span>}
          {unsaved && <span className="purchaseBarUnsaved">저장 안 됨</span>}
        </span>
        {b && (
          <span className={"purchaseBarBudget" + (b.over ? " over" : "")}>
            <BudgetMeter usage={b.usage} />
            {b.usage}%
          </span>
        )}
        <span className="purchaseBarMore">자세히</span>
      </button>
    </div>
  );
}
