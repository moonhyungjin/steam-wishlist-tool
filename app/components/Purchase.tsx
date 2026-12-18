"use client";
import { useEffect, useRef, useState } from "react";
import type { Game } from "../types";
import { formatMoney, lowestPriceStatus } from "../gameLogic";
import {
  COUNTED,
  budgetStatus,
  endsSoon,
  originalOf,
  parseBudgetInput,
  priceState,
  type PriceState,
  type PurchaseStore,
  type PurchaseSummary,
} from "../purchase";
import { CloseButton } from "./CloseButton";

// 구매 후보 UI: the per-game toggle, the summary bar under the list and the detail sheet. This is
// the site's own list - every label avoids "장바구니에 담기"/"결제" wording so nobody expects the
// games to show up in their real Steam cart.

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

const money = (cents: number, currency: string) => formatMoney(cents / 100, currency);

const EXCLUDED_LABELS: Partial<Record<PriceState, string>> = {
  loading: "불러오는 중",
  soon: "출시 예정",
  noPrice: "가격 미확인",
  gone: "찜목록에서 빠짐",
};
function excludedText(ex: PurchaseSummary["excluded"]): string {
  return (Object.keys(EXCLUDED_LABELS) as PriceState[])
    .filter((k) => ex[k])
    .map((k) => `${EXCLUDED_LABELS[k]} ${ex[k]}`)
    .join(" · ");
}
const excludedCount = (ex: PurchaseSummary["excluded"]) =>
  Object.values(ex).reduce((a, b) => a + (b ?? 0), 0);

function BudgetMeter({ usage }: { usage: number }) {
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
  onOpen,
}: {
  summary: PurchaseSummary;
  budget: number | undefined;
  currency: string;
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
            구매 후보 <span className="purchaseBarSel">선택 {summary.selected}/{summary.total}</span>
          </span>
          <strong className="purchaseBarSum">{money(summary.finalSum, currency)}</strong>
          {skipped > 0 && <span className="purchaseBarSkip">{skipped}개 제외</span>}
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

function BudgetRow({
  finalSum,
  budget,
  currency,
  onSet,
}: {
  finalSum: number;
  budget: number | undefined;
  currency: string;
  onSet: (cents: number | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const b = budgetStatus(finalSum, budget);
  const valid = parseBudgetInput(text) != null;
  if (editing)
    return (
      <form
        className="budgetEdit"
        onSubmit={(e) => {
          e.preventDefault();
          const cents = parseBudgetInput(text);
          if (cents == null) return;
          onSet(cents);
          setEditing(false);
        }}
      >
        <label className="budgetEditLabel" htmlFor="purchaseBudgetInput">
          예산 ({currency})
        </label>
        <input
          id="purchaseBudgetInput"
          className="budgetInput"
          inputMode="decimal"
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="예: 50000"
        />
        <button type="submit" className="purchaseSmallBtn primary" disabled={!valid}>
          저장
        </button>
        <button type="button" className="purchaseSmallBtn" onClick={() => setEditing(false)}>
          취소
        </button>
      </form>
    );
  const startEdit = () => {
    setText(budget ? String(budget / 100) : "");
    setEditing(true);
  };
  if (!b)
    return (
      <div className="budgetRow">
        <span className="budgetNone">예산 없음</span>
        <button type="button" className="purchaseSmallBtn" onClick={startEdit}>
          예산 설정
        </button>
      </div>
    );
  return (
    <div className={"budgetRow" + (b.over ? " over" : "")}>
      <div className="budgetLine">
        <span>
          예산 <strong>{money(b.budget, currency)}</strong>
        </span>
        <span className="budgetLeft">
          {b.over ? `${money(b.over, currency)} 초과` : `${money(b.remaining, currency)} 남음`}
        </span>
      </div>
      <div className="budgetLine">
        <BudgetMeter usage={b.usage} />
        <span className="budgetUsage">{b.usage}% 사용</span>
        <button type="button" className="purchaseSmallBtn" onClick={startEdit}>
          수정
        </button>
        <button type="button" className="purchaseSmallBtn" onClick={() => onSet(null)}>
          해제
        </button>
      </div>
    </div>
  );
}

function PriceLine({ g, state, currency }: { g: Game | undefined; state: PriceState; currency: string }) {
  if (state === "priced") {
    const orig = originalOf(g!);
    return (
      <span className="purchasePrice">
        {orig > g!.priceValue! && <s>{money(orig, currency)}</s>}
        <strong>{money(g!.priceValue!, currency)}</strong>
        {g!.discountPercent > 0 && <span className="purchaseCut">-{g!.discountPercent}%</span>}
      </span>
    );
  }
  if (state === "free") return <span className="purchasePrice"><strong>무료</strong></span>;
  return <span className="purchasePrice muted">{EXCLUDED_LABELS[state]}</span>;
}

// A native <dialog>: a side sheet on desktop, a bottom sheet on phones (CSS).
export function PurchaseDialog({
  open,
  onClose,
  store,
  summary,
  games,
  wishlist,
  ownerId,
  currency,
  budget,
  onToggleSelect,
  onSelectAll,
  onRemove,
  onClear,
  onSetBudget,
}: {
  open: boolean;
  onClose: () => void;
  store: PurchaseStore;
  summary: PurchaseSummary;
  games: Record<number, Game>;
  wishlist: ReadonlySet<number> | null;
  ownerId: string;
  currency: string;
  budget: number | undefined;
  onToggleSelect: (appid: number, on: boolean) => void;
  onSelectAll: (on: boolean) => void;
  onRemove: (appids: number[]) => void;
  onClear: () => void;
  onSetBudget: (cents: number | null) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const allRef = useRef<HTMLInputElement>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  // "Now" for the 48h badge, taken when the sheet opens - no ticking timer needed.
  const [now, setNow] = useState(0);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setNow(Date.now());
      setConfirmClear(false);
      d.showModal();
    }
    if (!open && d.open) d.close();
  }, [open]);
  useEffect(() => {
    if (allRef.current)
      allRef.current.indeterminate = summary.selected > 0 && summary.selected < summary.total;
  }, [summary.selected, summary.total]);

  const rows = store.items.map((e) => {
    const g = games[e.appid];
    const state = priceState(g, !wishlist || wishlist.has(e.appid));
    return { e, g, state, soon: COUNTED.has(state) && endsSoon(g, now) };
  });
  // Counted ones first, ending-soon on top; then the ones left out of the totals.
  rows.sort(
    (a, b) =>
      Number(!COUNTED.has(a.state)) - Number(!COUNTED.has(b.state)) ||
      Number(b.soon) - Number(a.soon) ||
      a.e.addedAt - b.e.addedAt,
  );
  const gone = rows.filter((r) => r.state === "gone").map((r) => r.e.appid);
  const atLow = rows.filter((r) => r.g && lowestPriceStatus(r.g) === "at-low").length;
  const skipped = excludedCount(summary.excluded);

  return (
    <dialog
      ref={ref}
      className="purchaseDialog"
      aria-labelledby="purchaseTitle"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="purchaseBody">
        <div className="purchaseHead">
          <h3 id="purchaseTitle">
            구매 후보 <span className="purchaseHeadCount">{summary.total}개</span>
          </h3>
          <CloseButton label="구매 후보 닫기" onClick={onClose} />
        </div>
        <p className="purchaseNote">
          이 사이트에만 저장되는 목록이에요. Steam 장바구니에는 담기지 않아요.
        </p>

        <section className="purchaseTotals" aria-label="합계">
          <div className="purchaseTotalRow">
            <span>정상가 합계</span>
            <span>{money(summary.originalSum, currency)}</span>
          </div>
          <div className="purchaseTotalRow discount">
            <span>할인</span>
            <span>
              −{money(summary.discountSum, currency)}
              {summary.discountRate > 0 && ` (−${summary.discountRate}%)`}
            </span>
          </div>
          <div className="purchaseTotalRow final">
            <span>예상 결제 금액</span>
            <strong>{money(summary.finalSum, currency)}</strong>
          </div>
          {skipped > 0 && (
            <p className="purchaseSkipped">
              가격을 알 수 없는 {skipped}개는 합계에서 뺐어요 ({excludedText(summary.excluded)})
            </p>
          )}
          <BudgetRow
            finalSum={summary.finalSum}
            budget={budget}
            currency={currency}
            onSet={onSetBudget}
          />
        </section>

        <div className="purchaseListHead">
          <label className="purchaseAll">
            <input
              ref={allRef}
              type="checkbox"
              checked={summary.total > 0 && summary.selected === summary.total}
              onChange={(e) => onSelectAll(e.target.checked)}
            />
            전체 선택
          </label>
          <span className="purchaseSelCount">
            선택 {summary.selected}/{summary.total}
            {atLow > 0 && ` · 역대 최저 ${atLow}개`}
          </span>
          {confirmClear ? (
            <span className="purchaseConfirm">
              <button
                type="button"
                className="purchaseSmallBtn danger"
                onClick={() => {
                  onClear();
                  setConfirmClear(false);
                }}
              >
                모두 비우기
              </button>
              <button type="button" className="purchaseSmallBtn" onClick={() => setConfirmClear(false)}>
                취소
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="purchaseSmallBtn"
              disabled={!summary.total}
              onClick={() => setConfirmClear(true)}
            >
              전체 비우기
            </button>
          )}
        </div>

        {rows.length === 0 ? (
          <p className="purchaseEmpty">
            찜목록의 장바구니 아이콘을 눌러 구매 후보를 담아 보세요.
          </p>
        ) : (
          <ul className="purchaseList">
            {rows.map(({ e, g, state, soon }) => {
              const name = g?.name ?? `Steam App ${e.appid}`;
              const low = g ? lowestPriceStatus(g) : "none";
              return (
                <li key={e.appid} className={"purchaseItem" + (e.selected ? "" : " off")}>
                  <input
                    type="checkbox"
                    className="purchaseItemCheck"
                    checked={e.selected}
                    onChange={(ev) => onToggleSelect(e.appid, ev.target.checked)}
                    aria-label={`${name} 합계에 포함`}
                  />
                  <span className="purchaseThumb">
                    {g?.headerImage ? <img src={g.headerImage} alt="" loading="lazy" /> : null}
                  </span>
                  <span className="purchaseItemInfo">
                    <span className="purchaseItemName">{name}</span>
                    <span className="purchaseItemMeta">
                      <PriceLine g={g} state={state} currency={currency} />
                      {low === "at-low" && <span className="purchaseTag low">역대 최저</span>}
                      {soon && <span className="purchaseTag soon">48시간 내 할인 종료</span>}
                    </span>
                  </span>
                  <a
                    className="purchaseStoreLink"
                    href={`https://store.steampowered.com/app/${e.appid}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Steam 상점
                  </a>
                  <button
                    type="button"
                    className="purchaseRemove"
                    aria-label={`${name} 구매 후보에서 빼기`}
                    title="구매 후보에서 빼기"
                    onClick={() => onRemove([e.appid])}
                  >
                    ×
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {gone.length > 0 && (
          <button type="button" className="purchaseSmallBtn" onClick={() => onRemove(gone)}>
            찜목록에서 빠진 {gone.length}개 정리
          </button>
        )}

        <div className="purchaseFoot">
          <a
            className="purchaseWishlistLink"
            href={`https://store.steampowered.com/wishlist/profiles/${ownerId}/`}
            target="_blank"
            rel="noopener noreferrer"
          >
            Steam 찜목록 열기
          </a>
          <p className="purchaseFootNote">
            Steam 찜목록에서 직접 장바구니에 담을 수 있어요. 번들·보유 게임 할인 등으로 실제 결제
            금액은 다를 수 있으니 Steam에서 최종 확인해 주세요.
          </p>
        </div>
      </div>
    </dialog>
  );
}
