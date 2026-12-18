"use client";
import { useEffect, useRef, useState } from "react";
import type { Game } from "../types";
import { lowestPriceStatus } from "../gameLogic";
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
import type { usePurchase } from "../usePurchase";
import { CloseButton } from "./CloseButton";
import { BudgetMeter, EXCLUDED_LABELS, excludedCount, excludedText, money } from "./Purchase";

type PurchaseState = ReturnType<typeof usePurchase>;
type PurchaseActions = Pick<
  PurchaseState,
  | "selectPurchase"
  | "selectAllPurchase"
  | "removePurchase"
  | "clearPurchase"
  | "setPurchaseBudget"
  | "retryPurchaseSave"
>;

// The 구매 후보 sheet: a native <dialog> (focus trap, Escape, focus back to the bar on close) - a
// side sheet on desktop, a bottom sheet on phones. Only the dialog element stays mounted; its
// content exists only while it's open, so nothing here runs for a closed sheet and nothing typed
// into it (an unsaved budget) outlives a close.
export function PurchaseDialog({
  purchase,
  games,
  ownerId,
  country,
  currency,
}: {
  purchase: PurchaseState;
  games: Record<number, Game>;
  ownerId: string;
  country: string;
  currency: string;
}) {
  const open = purchase.purchaseOpen;
  const onClose = purchase.closePurchase;
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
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
      {open && (
        <PurchaseSheet
          onClose={onClose}
          store={purchase.purchase}
          summary={purchase.purchaseSummary}
          games={games}
          wishlist={purchase.purchaseOnWishlist}
          ownerId={ownerId}
          country={country}
          currency={currency}
          budget={purchase.purchaseBudget}
          unsaved={purchase.purchaseUnsaved}
          actions={purchase}
        />
      )}
    </dialog>
  );
}

type SheetProps = {
  store: PurchaseStore;
  summary: PurchaseSummary;
  games: Record<number, Game>;
  wishlist: ReadonlySet<number> | null;
  ownerId: string;
  country: string;
  currency: string;
  budget: number | undefined;
  unsaved: boolean;
  actions: PurchaseActions;
};

function PurchaseSheet({
  onClose,
  store,
  summary,
  games,
  wishlist,
  ownerId,
  country,
  currency,
  budget,
  unsaved,
  actions,
}: { onClose: () => void } & SheetProps) {
  const allRef = useRef<HTMLInputElement>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  // "Now" for the 48h tag, taken when the sheet opens - no ticking timer needed.
  const [now] = useState(() => Date.now());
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
    <div className="purchaseBody">
      <div className="purchaseHead">
        <h3 id="purchaseTitle">
          구매 후보 <span className="purchaseHeadCount">{summary.total}개</span>
        </h3>
        <CloseButton label="구매 후보 닫기" onClick={onClose} />
      </div>
      {unsaved ? (
        <p className="purchaseUnsaved" role="alert">
          이 브라우저에 저장하지 못했어요 (저장 공간 부족 등). 지금 창을 닫으면 최근 변경이 사라질
          수 있어요.
          <button type="button" className="purchaseSmallBtn" onClick={actions.retryPurchaseSave}>
            다시 저장
          </button>
        </p>
      ) : (
        <p className="purchaseNote">
          이 사이트에만 저장되는 목록이에요. Steam 장바구니에는 담기지 않아요.
        </p>
      )}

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
        {/* Keyed so an edit in progress never carries over to another account or region. */}
        <BudgetRow
          key={`${ownerId}:${country}`}
          finalSum={summary.finalSum}
          budget={budget}
          currency={currency}
          onSet={actions.setPurchaseBudget}
        />
      </section>

      <div className="purchaseListHead">
        <label className="purchaseAll">
          <input
            ref={allRef}
            type="checkbox"
            checked={summary.total > 0 && summary.selected === summary.total}
            onChange={(e) => actions.selectAllPurchase(e.target.checked)}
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
                actions.clearPurchase();
                setConfirmClear(false);
              }}
            >
              모두 비우기
            </button>
            <button
              type="button"
              className="purchaseSmallBtn"
              onClick={() => setConfirmClear(false)}
            >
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
        <p className="purchaseEmpty">찜목록의 장바구니 아이콘을 눌러 구매 후보를 담아 보세요.</p>
      ) : (
        <ul className="purchaseList">
          {rows.map(({ e, g, state, soon }) => {
            const name = g?.name ?? `Steam App ${e.appid}`;
            return (
              <li key={e.appid} className={"purchaseItem" + (e.selected ? "" : " off")}>
                <input
                  type="checkbox"
                  className="purchaseItemCheck"
                  checked={e.selected}
                  onChange={(ev) => actions.selectPurchase(e.appid, ev.target.checked)}
                  aria-label={`${name} 합계에 포함`}
                />
                <span className="purchaseThumb">
                  {g?.headerImage ? <img src={g.headerImage} alt="" loading="lazy" /> : null}
                </span>
                <span className="purchaseItemInfo">
                  <span className="purchaseItemName">{name}</span>
                  <span className="purchaseItemMeta">
                    <PriceLine g={g} state={state} currency={currency} />
                    {g && lowestPriceStatus(g) === "at-low" && (
                      <span className="purchaseTag low">역대 최저</span>
                    )}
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
                  onClick={() => actions.removePurchase([e.appid])}
                >
                  ×
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {gone.length > 0 && (
        <button
          type="button"
          className="purchaseSmallBtn"
          onClick={() => actions.removePurchase(gone)}
        >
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

function PriceLine({
  g,
  state,
  currency,
}: {
  g: Game | undefined;
  state: PriceState;
  currency: string;
}) {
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
  if (state === "free")
    return (
      <span className="purchasePrice">
        <strong>무료</strong>
      </span>
    );
  return <span className="purchasePrice muted">{EXCLUDED_LABELS[state]}</span>;
}
