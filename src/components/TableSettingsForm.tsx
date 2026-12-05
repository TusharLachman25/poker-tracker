import { useState, type ReactNode } from 'react';
import { parseMoney, toInput } from '../lib/money';
import type { PokerSettings, RabbitHunt } from '../lib/poker/types';
import { Field } from './ui';

const TIMERS = [15, 20, 30, 45, 60, 90, 120];
const DEAL_DELAYS = [3, 5, 8, 10, 15, 20, 30, 45, 60];

const seconds = (s: number) =>
  s === 0 ? 'No limit' : s < 60 ? `${s} seconds` : s === 60 ? '1 minute' : `${s / 60} minutes`;

/** Two or three mutually exclusive options, as one control. */
function Choice<T extends string | boolean>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={`seg-opt ${o.value === value ? 'active' : ''}`.trim()}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Rule({ label, hint, children }: { label: string; hint: ReactNode; children: ReactNode }) {
  return (
    <div className="field">
      <label>{label}</label>
      {children}
      <span className="hint">{hint}</span>
    </div>
  );
}

/**
 * Everything about a table its host decides: the same form opens a table
 * and changes one. Money is typed as text and turned into cents on submit,
 * so "0.1" isn't fought over while it's being typed.
 */
export function TableSettingsForm({
  initial,
  submitLabel,
  busy,
  error,
  handInPlay = false,
  minSeats = 2,
  onSubmit,
}: {
  initial: PokerSettings;
  submitLabel: string;
  busy: boolean;
  error?: string | null;
  /** Editing mid-hand: the blinds and the raise rule wait for the next hand. */
  handInPlay?: boolean;
  /** Seats can't drop below one past the highest seat in use. */
  minSeats?: number;
  onSubmit: (settings: PokerSettings) => void;
}) {
  const [name, setName] = useState(initial.name);
  const [single, setSingle] = useState(initial.smallBlind === 0);
  const [small, setSmall] = useState(toInput(initial.smallBlind || Math.max(1, Math.round(initial.bigBlind / 2))));
  const [big, setBig] = useState(toInput(initial.bigBlind));
  const [buyIn, setBuyIn] = useState(toInput(initial.buyIn));
  const [seats, setSeats] = useState(Math.max(initial.maxSeats, minSeats));
  const [turn, setTurn] = useState(initial.turnSeconds);
  const [anyRaise, setAnyRaise] = useState(initial.anyRaise);
  const [runTwice, setRunTwice] = useState(initial.runTwice);
  const [autoDeal, setAutoDeal] = useState(initial.autoDeal);
  const [dealDelay, setDealDelay] = useState(initial.dealDelay);
  // A database still on 1.6 can't show the rest of the board: don't offer it.
  const [rabbit, setRabbit] = useState<RabbitHunt | undefined>(initial.rabbitHunt);

  const sb = single ? 0 : parseMoney(small);
  const bb = parseMoney(big);
  const bi = parseMoney(buyIn);
  const problem = !name.trim()
    ? 'Give the table a name.'
    : !single && sb <= 0
      ? 'The small blind has to be more than zero.'
      : bb <= 0
        ? `The ${single ? 'blind' : 'big blind'} has to be more than zero.`
        : bb < sb
          ? "The big blind can't be smaller than the small blind."
          : bi < bb
            ? `The buy-in has to be at least the ${single ? 'blind' : 'big blind'}.`
            : null;

  // Keep the current values on offer even if they're not one of the usual ones.
  // No limit (0) goes last, after the longest clock.
  const timers = [...[...new Set([...TIMERS, initial.turnSeconds])].filter((s) => s > 0).sort((a, b) => a - b), 0];
  const delays = [...new Set([...DEAL_DELAYS, initial.dealDelay])].sort((a, b) => a - b);

  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (problem || busy) return;
        onSubmit({
          name: name.trim(),
          smallBlind: sb,
          bigBlind: bb,
          buyIn: bi,
          maxSeats: seats,
          turnSeconds: turn,
          anyRaise,
          runTwice,
          autoDeal,
          dealDelay,
          ...(rabbit ? { rabbitHunt: rabbit } : {}),
        });
      }}
    >
      <Field label="Table name">
        <input className="input" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} autoCapitalize="words" />
      </Field>

      <Rule
        label="Blinds"
        hint={single ? 'One blind, posted by the player after the button, who also gets to raise if everyone just calls.' : 'A small and a big blind, the usual way.'}
      >
        <Choice
          label="Blinds"
          value={single}
          onChange={setSingle}
          options={[
            { value: false, label: 'Small + big' },
            { value: true, label: 'Single blind' },
          ]}
        />
      </Rule>

      <div className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
        {!single ? (
          <div className="grow">
            <Field label="Small blind">
              <input className="input input-money" inputMode="decimal" value={small} onChange={(e) => setSmall(e.target.value)} />
            </Field>
          </div>
        ) : null}
        <div className="grow">
          <Field label={single ? 'Blind' : 'Big blind'}>
            <input className="input input-money" inputMode="decimal" value={big} onChange={(e) => setBig(e.target.value)} />
          </Field>
        </div>
        <div className="grow">
          <Field label="Buy-in">
            <input className="input input-money" inputMode="decimal" value={buyIn} onChange={(e) => setBuyIn(e.target.value)} />
          </Field>
        </div>
      </div>

      <Rule
        label="Raises"
        hint={
          anyRaise
            ? 'Bet or raise any amount, down to 1c. Every raise lets everyone raise again.'
            : 'Each raise is at least the size of the last bet or raise, as in a casino.'
        }
      >
        <Choice
          label="Raises"
          value={anyRaise}
          onChange={setAnyRaise}
          options={[
            { value: false, label: 'Standard minimum' },
            { value: true, label: 'Any amount' },
          ]}
        />
      </Rule>

      <Rule
        label="Run it twice"
        hint="When everyone’s all-in with cards to come, the players in the hand can all agree to deal the rest twice and split each pot between the two boards."
      >
        <Choice
          label="Run it twice"
          value={runTwice}
          onChange={setRunTwice}
          options={[
            { value: true, label: 'Allowed' },
            { value: false, label: 'Off' },
          ]}
        />
      </Rule>

      {rabbit ? (
        <Rule
          label="Show the rest of the board"
          hint={
            rabbit === 'never'
              ? 'When everyone folds before the river, the cards still to come stay unseen.'
              : `When everyone folds before the river, ${rabbit === 'always' ? 'the cards still to come turn over anyway' : 'anyone at the table can tap Show the rest to turn over the cards still to come'}: just to see what would have happened. They change nothing.`
          }
        >
          <Choice
            label="Show the rest of the board"
            value={rabbit}
            onChange={setRabbit}
            options={[
              { value: 'never', label: 'Never' },
              { value: 'ask', label: 'When asked' },
              { value: 'always', label: 'Always' },
            ]}
          />
        </Rule>
      ) : null}

      <Rule
        label="Next hand"
        hint={autoDeal ? 'Each hand deals itself once the last one has been on screen this long.' : 'The host taps Deal when everyone’s ready.'}
      >
        <div className="row" style={{ gap: 8 }}>
          <div className="grow">
            <Choice
              label="Next hand"
              value={autoDeal}
              onChange={setAutoDeal}
              options={[
                { value: true, label: 'Deals itself' },
                { value: false, label: 'Host deals' },
              ]}
            />
          </div>
          {autoDeal ? (
            <select
              className="input"
              style={{ width: 'auto' }}
              value={dealDelay}
              aria-label="Seconds between hands"
              onChange={(e) => setDealDelay(Number(e.target.value))}
            >
              {delays.map((s) => (
                <option key={s} value={s}>
                  after {s}s
                </option>
              ))}
            </select>
          ) : null}
        </div>
      </Rule>

      <div className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
        <div className="grow">
          <Field label="Seats">
            <select className="input" aria-label="Seats" value={seats} onChange={(e) => setSeats(Number(e.target.value))}>
              {[2, 3, 4, 5, 6, 7, 8, 9]
                .filter((n) => n >= minSeats)
                .map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
            </select>
          </Field>
        </div>
        <div className="grow">
          <Field label="Time to act">
            <select className="input" aria-label="Time to act" value={turn} onChange={(e) => setTurn(Number(e.target.value))}>
              {timers.map((s) => (
                <option key={s} value={s}>
                  {seconds(s)}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </div>
      <p className="hint">
        Run out of time and you check if you can, or fold if you can&apos;t, then sit out until you
        tap back in. On your turn you can take another minute as often as you like; once someone
        has thought for a minute, the host can call the clock, leaving them 30 seconds.
        {handInPlay ? ' Blinds, buy-in and the raise rule change from the next hand; everything else straight away.' : ''}
      </p>

      {error || problem ? (
        <div className="banner banner-error">
          <span>⚠️</span>
          <span>{error || problem}</span>
        </div>
      ) : null}

      <button className="btn btn-primary btn-block" type="submit" disabled={busy || Boolean(problem)}>
        {busy ? 'Saving…' : submitLabel}
      </button>
    </form>
  );
}
