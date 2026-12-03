/**
 * Cards travel as integers 0..51, exactly as the database deals them:
 * rank = card / 4 (two up to ace), suit = card % 4.
 */

export type Suit = 'clubs' | 'diamonds' | 'hearts' | 'spades';

const SUITS: Suit[] = ['clubs', 'diamonds', 'hearts', 'spades'];
const RANK_LABELS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const RANK_NAMES = ['Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Jack', 'Queen', 'King', 'Ace'];

export function suitOf(card: number): Suit {
  return SUITS[card % 4];
}

/** "A", "10", "7". */
export function rankLabel(card: number): string {
  return RANK_LABELS[Math.floor(card / 4)];
}

/** "Ace of spades", for screen readers. */
export function cardName(card: number): string {
  return `${RANK_NAMES[Math.floor(card / 4)]} of ${suitOf(card)}`;
}

/**
 * Plain text for the hand log: "A♠ 10♦". The trailing U+FE0E asks for the
 * text form of the suit: several platforms otherwise draw these as colour
 * emoji, which ignore the text colour.
 */
export function cardText(card: number): string {
  return `${rankLabel(card)}${{ clubs: '♣', diamonds: '♦', hearts: '♥', spades: '♠' }[suitOf(card)]}︎`;
}
