import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { documentLines } from '../../escpos/documents.ts';
import { billToDoc, type BillLike } from '../../shared/bill-doc.ts';
import { formatPaise, parseRupees } from '../../shared/money.ts';
import { splitAmount } from '../../core/gst.ts';
import { ApiError, get, post, errorText } from '../api.ts';
import { ReceiptPreview } from '../components/receipt-preview.ts';
import { Banner, Field, Icon, Loading } from '../components/ui.tsx';
import { isOrderLabel, placeOf } from '../../shared/place.ts';
import { usePos } from './session.tsx';

interface Bill extends BillLike {
  id: string;
  tableId: string;
  status: 'unpaid' | 'paid' | 'refunded' | 'void';
  paid: number;
  refunded: number;
  balance: number;
  voidReason: string | null;
  payments: { id: string; method: 'cash' | 'card' | 'upi'; amount: number; reference: string | null; by: string | null; at: string }[];
  refunds: { id: string; method: string; amount: number; reason: string; by: string | null; at: string }[];
}

const METHOD_LABEL = { cash: 'Cash', card: 'Card', upi: 'UPI' } as const;
const STATUS_LABEL = { unpaid: 'Unpaid', paid: 'Paid', refunded: 'Refunded', void: 'VOID' } as const;
const message = errorText;
const rupees = (p: number) => (p / 100).toFixed(2).replace(/\.00$/, '');

export function BillPage() {
  const { id } = useParams();
  const { can } = usePos();
  const [bill, setBill] = useState<Bill | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      setBill((await get<{ bill: Bill }>(`/api/bills/${id}`)).bill);
    } catch (e) {
      setError(message(e, 'Could not load the bill.'));
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  const done = async (r: { bill: Bill; message: string; change?: number | null }) => {
    setBill(r.bill);
    setError('');
    setNote(r.change ? `${r.message}. Change to return: ${formatPaise(r.change)}.` : r.message);
  };

  if (!bill) return error ? <Banner kind="error">{error}</Banner> : <Loading />;
  const chip = bill.status === 'unpaid' ? 'busy' : bill.status === 'void' ? 'billed' : 'free';

  return (
    <div className="bill-screen">
      <section className="stack" aria-label="Bill">
        <div className="row toolbar">
          <div>
            <Link to={bill.status === 'unpaid' || bill.status === 'void' ? `/tables/${bill.tableId}` : isOrderLabel(bill.table) ? '/orders' : '/tables'} className="back">
              <Icon name="arrow_back" /> {bill.status === 'unpaid' || bill.status === 'void' ? placeOf(bill.table) : isOrderLabel(bill.table) ? 'Orders' : 'Tables'}
            </Link>
            <h1 className="page-title">Bill {bill.invoice}</h1>
          </div>
          <div className="row-left">
            <span className={`chip ${chip}`}>{STATUS_LABEL[bill.status]}</span>
            <ReprintButton billId={bill.id} />
          </div>
        </div>
        <ReceiptPreview lines={documentLines(billToDoc(bill))} title={`Bill ${bill.invoice}`} />
      </section>
      <aside className="card panel" aria-label="Payment panel">
        <div className="row">
          <span>Total</span>
          <b className="money total">{formatPaise(bill.total)}</b>
        </div>
        <div className="row">
          <span>Paid</span>
          <span>{formatPaise(bill.paid)}</span>
        </div>
        {bill.refunded ? (
          <div className="row">
            <span>Refunded</span>
            <span>{formatPaise(bill.refunded)}</span>
          </div>
        ) : null}
        {bill.status === 'unpaid' ? (
          <div className="row">
            <b>Balance due</b>
            <b className="money">{formatPaise(bill.balance)}</b>
          </div>
        ) : null}
        {note ? <Banner kind="ok">{note}</Banner> : null}
        {error ? <Banner kind="error">{error}</Banner> : null}
        {bill.status === 'void' ? <Banner kind="warn">This bill is void{bill.voidReason ? `: ${bill.voidReason}` : ''}. It is excluded from sales.</Banner> : null}
        {bill.status === 'unpaid' && can('payment.record') ? <PaymentForm bill={bill} onDone={done} onError={setError} /> : null}
        {bill.payments.length ? (
          <div>
            <b>Payments</b>
            <ul className="plain">
              {bill.payments.map((p) => (
                <li key={p.id} className="row">
                  <span>
                    {METHOD_LABEL[p.method]}
                    {p.reference ? ` · ${p.reference}` : ''}
                  </span>
                  <span>{formatPaise(p.amount)}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {bill.refunds.length ? (
          <div>
            <b>Refunds</b>
            <ul className="plain">
              {bill.refunds.map((r) => (
                <li key={r.id} className="row">
                  <span>{r.reason}</span>
                  <span>−{formatPaise(r.amount)}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {bill.status === 'unpaid' && bill.paid === 0 && can('bill.issue') ? <VoidForm bill={bill} onDone={done} onError={setError} /> : null}
        {bill.status === 'paid' && can('payment.record') ? <RefundForm bill={bill} onDone={done} onError={setError} /> : null}
      </aside>
    </div>
  );
}

type Done = (r: { bill: Bill; message: string; change?: number | null }) => Promise<void>;

function PaymentForm({ bill, onDone, onError }: { bill: Bill; onDone: Done; onError: (m: string) => void }) {
  const [method, setMethod] = useState<'cash' | 'card' | 'upi'>('cash');
  const [amount, setAmount] = useState(rupees(bill.balance));
  const [received, setReceived] = useState('');
  const [reference, setReference] = useState('');
  const [parts, setParts] = useState('2');
  const [split, setSplit] = useState<number[] | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  useEffect(() => setAmount(rupees(bill.balance)), [bill.balance]);
  useEffect(() => {
    // F5 Record payment (DESIGN.md); stops the browser reloading the till by accident.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'F5') return;
      e.preventDefault();
      (document.getElementById('record-payment') as HTMLButtonElement | null)?.click();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const amt = parseRupees(amount);
  const rec = received.trim() ? parseRupees(received) : null;
  const change = method === 'cash' && amt !== null && rec !== null && rec >= amt ? rec - amt : null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (amt === null || amt <= 0) return setFields({ amount: 'Enter an amount like 263 or 263.50.' });
    if (method === 'cash' && received.trim() && (rec === null || rec < amt)) return setFields({ received: `Amount received must be at least ${formatPaise(amt)}.` });
    setFields({});
    try {
      const r = await post(`/api/bills/${bill.id}/payments`, {
        method, amount: amt, ...(method === 'cash' && rec !== null ? { received: rec } : {}), ...(method !== 'cash' && reference.trim() ? { reference } : {}),
      });
      setReceived('');
      setReference('');
      if (split) setSplit(split.slice(1).length ? split.slice(1) : null);
      await onDone(r);
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
      else onError(message(err, 'Could not record the payment.'));
    }
  }

  return (
    <form className="stack" onSubmit={submit} aria-label="Record payment">
      <div className="tabs" role="tablist" aria-label="Payment method">
        {(['cash', 'card', 'upi'] as const).map((m) => (
          <button key={m} type="button" role="tab" aria-selected={method === m} className="btn" onClick={() => setMethod(m)}>
            {METHOD_LABEL[m]}
          </button>
        ))}
      </div>
      <Field label="Amount (₹)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} error={fields.amount} />
      {method === 'cash' ? (
        <Field
          label="Amount received (₹)"
          inputMode="decimal"
          value={received}
          onChange={(e) => setReceived(e.target.value)}
          error={fields.received}
          hint={change !== null ? <b>Change to return: {formatPaise(change)}</b> : 'Optional, to work out the change.'}
        />
      ) : (
        <Field label="Reference (optional)" value={reference} maxLength={60} onChange={(e) => setReference(e.target.value)} />
      )}
      <button className="btn primary big" type="submit" id="record-payment" aria-keyshortcuts="F5">
        Record payment <span className="kbd hide-phone">F5</span>
      </button>
      <div className="split">
        <Field label="Split into" inputMode="numeric" value={parts} onChange={(e) => setParts(e.target.value)} />
        <button
          type="button"
          className="btn"
          onClick={() => {
            const n = Number(parts);
            if (!Number.isInteger(n) || n < 2 || n > 20) return setFields({ split: 'Split into 2 to 20 parts.' });
            setFields({});
            const list = splitAmount(bill.balance, n);
            setSplit(list);
            setAmount(rupees(list[0]));
          }}
        >
          <Icon name="call_split" />
          Split
        </button>
      </div>
      {fields.split ? <span className="field-error">{fields.split}</span> : null}
      {split ? (
        <ol className="plain" aria-label="Split parts">
          {split.map((p, i) => (
            <li key={i} className="row">
              <span>Part {i + 1}</span>
              <button type="button" className="linkish" onClick={() => setAmount(rupees(p))}>
                {formatPaise(p)}
              </button>
            </li>
          ))}
        </ol>
      ) : null}
    </form>
  );
}

function ApproverPin({ value, onChange, error, what }: { value: string; onChange: (v: string) => void; error?: string; what: string }) {
  const { can } = usePos();
  if (can('approval.give')) return null;
  return (
    <Field
      label="Manager or owner PIN"
      type="password"
      inputMode="numeric"
      maxLength={4}
      autoComplete="off"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      error={error}
      hint={`A manager or owner must approve this ${what}.`}
    />
  );
}

function VoidForm({ bill, onDone, onError }: { bill: Bill; onDone: Done; onError: (m: string) => void }) {
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [pin, setPin] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  if (!open) {
    return (
      <button type="button" className="btn danger" onClick={() => setOpen(true)}>
        <Icon name="block" />
        Void bill
      </button>
    );
  }
  return (
    <form
      className="stack"
      aria-label="Void bill"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          const r = await post(`/api/bills/${bill.id}/void`, { reason, approverPin: pin || undefined });
          await onDone(r);
          nav(`/tables/${bill.tableId}`);
        } catch (err) {
          if (err instanceof ApiError && err.code === 'wrong_approver') setFields({ pin: err.message });
          else if (err instanceof ApiError && err.code === 'approval_required') setFields({ pin: err.message });
          else if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
          else onError(message(err, 'Could not void the bill.'));
        }
      }}
    >
      <b>Void bill</b>
      <Field label="Reason" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} error={fields.reason} autoFocus />
      <ApproverPin value={pin} onChange={setPin} error={fields.pin} what="void" />
      <div className="actions">
        <button className="btn danger" type="submit">Void bill</button>
        <button className="btn" type="button" onClick={() => setOpen(false)}>Keep bill</button>
      </div>
    </form>
  );
}

function RefundForm({ bill, onDone, onError }: { bill: Bill; onDone: Done; onError: (m: string) => void }) {
  const [open, setOpen] = useState(false);
  const left = bill.paid - bill.refunded;
  const [amount, setAmount] = useState(rupees(left));
  const [method, setMethod] = useState('cash');
  const [reason, setReason] = useState('');
  const [pin, setPin] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  if (!open) {
    return (
      <button type="button" className="btn" onClick={() => setOpen(true)}>
        <Icon name="undo" />
        Refund
      </button>
    );
  }
  return (
    <form
      className="stack"
      aria-label="Refund"
      onSubmit={async (e) => {
        e.preventDefault();
        const a = parseRupees(amount);
        if (a === null || a <= 0) return setFields({ amount: 'Enter an amount like 50 or 50.50.' });
        try {
          const r = await post(`/api/bills/${bill.id}/refund`, { amount: a, method, reason, approverPin: pin || undefined });
          setOpen(false);
          await onDone(r);
        } catch (err) {
          if (err instanceof ApiError && (err.code === 'wrong_approver' || err.code === 'approval_required')) setFields({ pin: err.message });
          else if (err instanceof ApiError && Object.keys(err.fields).length) setFields(err.fields);
          else onError(message(err, 'Could not record the refund.'));
        }
      }}
    >
      <b>Refund</b>
      <Field label="Refund amount (₹)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} error={fields.amount} hint={`Up to ${formatPaise(left)}.`} />
      <div className="field">
        <label htmlFor="refund-method">Method</label>
        <select id="refund-method" value={method} onChange={(e) => setMethod(e.target.value)}>
          <option value="cash">Cash</option>
          <option value="card">Card</option>
          <option value="upi">UPI</option>
        </select>
      </div>
      <Field label="Reason" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} error={fields.reason} />
      <ApproverPin value={pin} onChange={setPin} error={fields.pin} what="refund" />
      <div className="actions">
        <button className="btn primary" type="submit">Record refund</button>
        <button className="btn" type="button" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </form>
  );
}

function ReprintButton({ billId }: { billId: string }) {
  const [note, setNote] = useState('');
  async function reprint() {
    try {
      const r = await post<{ job: { status: string; error: string | null } }>(`/api/bills/${billId}/reprint`);
      setNote(r.job.status === 'printed' ? 'Reprint sent' : (r.job.error ?? 'Printing failed. See Prints.'));
    } catch (e) {
      setNote(errorText(e, 'Could not reprint. Try again.'));
    }
  }
  return (
    <>
      <button type="button" className="btn" onClick={() => void reprint()}>
        <Icon name="print" /> Reprint
      </button>
      {note ? <span role="status" className="muted small">{note}</span> : null}
    </>
  );
}
