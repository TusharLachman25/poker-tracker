import type { CSSProperties } from 'react';
import { cardName, rankLabel, suitOf, type Suit } from '../lib/poker/cards';

/**
 * Suits are drawn, not typed: ♠♥♦♣ come out as colour emoji on several
 * platforms, which ignore the text colour and look different everywhere.
 * The deck is four-colour (blue diamonds, green clubs), so a flush draw reads
 * at a glance on a small screen.
 */
export function SuitIcon({ suit, className }: { suit: Suit; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="currentColor">
      {suit === 'spades' ? (
        <path d="M12 2.6c-.5 0-.8.3-1.1.7-1.5 1.8-4.4 3.9-5.5 5.7-.8 1.2-1 2.2-1 3.2 0 2.3 1.7 4 3.9 4 1 0 1.8-.3 2.4-.9-.3 1.6-1 2.8-2 3.7-.4.3-.3.9.2.9h6.1c.5 0 .7-.6.3-.9-1-.9-1.8-2.1-2.1-3.7.6.6 1.4.9 2.4.9 2.2 0 3.9-1.7 3.9-4 0-1-.2-2-1-3.2-1.1-1.8-4-3.9-5.5-5.7-.3-.4-.6-.7-1-.7Z" />
      ) : suit === 'hearts' ? (
        <path d="M12 21.2s-7.6-4.7-9.7-9.3C.8 8.4 2.9 4.4 6.8 4.4c2.1 0 3.8 1.2 5.2 3.1 1.4-1.9 3.1-3.1 5.2-3.1 3.9 0 6 4 4.5 7.5-2.1 4.6-9.7 9.3-9.7 9.3Z" />
      ) : suit === 'diamonds' ? (
        <path d="M12 2.2 20.4 12 12 21.8 3.6 12Z" />
      ) : (
        <>
          <circle cx="12" cy="7.4" r="4.2" />
          <circle cx="7.1" cy="13.3" r="4.2" />
          <circle cx="16.9" cy="13.3" r="4.2" />
          <path d="M12 11c-.3 4-1.3 7.1-3.2 9.6h6.4C13.3 18.1 12.3 15 12 11Z" />
        </>
      )}
    </svg>
  );
}

export function PlayingCard({
  card,
  size = 'md',
  dim = false,
  glow = false,
  className = '',
  style,
}: {
  /** 0..51, or null/undefined for a face-down card. */
  card?: number | null;
  size?: 'sm' | 'md' | 'lg';
  /** Not part of the winning hand, or folded. */
  dim?: boolean;
  /** Part of the winning hand. */
  glow?: boolean;
  className?: string;
  /** For timing an animation: `--delay`. */
  style?: CSSProperties;
}) {
  const cls = ['pc', `pc-${size}`, dim ? 'pc-dim' : '', glow ? 'pc-glow' : '', className].filter(Boolean).join(' ');
  if (card === null || card === undefined) {
    return <div className={`${cls} pc-back`} style={style} role="img" aria-label="Face-down card" />;
  }
  const suit = suitOf(card);
  return (
    <div className={`${cls} pc-${suit}`} style={style} role="img" aria-label={cardName(card)}>
      <span className="pc-rank">{rankLabel(card)}</span>
      <SuitIcon suit={suit} className="pc-pip" />
      {size !== 'sm' ? <SuitIcon suit={suit} className="pc-big" /> : null}
    </div>
  );
}

/** A slot on the board where a card is still to come. */
export function CardSlot({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  return <div className={`pc pc-${size} pc-slot`} aria-hidden="true" />;
}
