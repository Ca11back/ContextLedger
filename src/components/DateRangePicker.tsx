import { useId, useRef, useState } from 'react';
import {
  calendarDate,
  type DateRange,
  datePresets,
  dateRangeLabel,
  matchesDatePreset,
  recentDays,
} from '../client/dates';
import '../date-range.css';

export function DateRangePicker<Bounds extends DateRange>({
  range,
  validateCustom,
  apply,
  clear,
  showRange,
  showClear = true,
  selectAll,
  allSelected,
  showLegend,
  maxDays,
}: {
  range: Bounds;
  validateCustom: (start: string, end: string) => Bounds | null;
  apply: (range: Bounds | Required<DateRange>) => void;
  clear?: () => void;
  showRange?: boolean;
  showClear?: boolean;
  selectAll?: () => void;
  allSelected?: boolean;
  showLegend?: boolean;
  maxDays?: number;
}) {
  const disclosure = useRef<HTMLDetailsElement>(null);
  const summary = useRef<HTMLElement>(null);
  const now = new Date();
  const active = !allSelected && (range.from !== undefined || range.to !== undefined);
  const options = datePresets.map(({ days, label }) => ({
    days,
    label,
    selected: !allSelected && matchesDatePreset(range, days, now),
  }));
  const custom = active && !options.some(({ selected }) => selected);
  return (
    <fieldset className="range-picker">
      <legend className={showLegend ? undefined : 'sr-only'}>日期范围</legend>
      {selectAll && (
        <button
          type="button"
          className="chip"
          aria-pressed={!!allSelected}
          onClick={() => {
            if (disclosure.current) disclosure.current.open = false;
            selectAll();
          }}
        >
          全部
        </button>
      )}
      {options.map(({ days, label, selected }) => (
        <button
          key={days}
          type="button"
          className="chip"
          aria-pressed={selected}
          onClick={() => {
            if (disclosure.current) disclosure.current.open = false;
            const bounds = recentDays(days);
            if (clear && bounds.from === range.from && bounds.to === range.to) clear();
            else apply(bounds);
          }}
        >
          {label}
        </button>
      ))}
      <details className="date-filter" ref={disclosure}>
        <summary className="chip" ref={summary} data-custom-active={custom || undefined}>
          自定义日期{custom && <span className="sr-only">（已应用）</span>}
        </summary>
        <CustomRangeForm
          key={`${range.from}:${range.to}`}
          range={range}
          validateCustom={validateCustom}
          maxDays={maxDays}
          apply={(bounds) => {
            summary.current?.focus();
            if (disclosure.current) disclosure.current.open = false;
            apply(bounds);
          }}
        />
      </details>
      {showRange && (
        <span className="active-date-range" role="status">
          {dateRangeLabel(range)}
        </span>
      )}
      {active && clear && showClear && (
        <button
          className="link small"
          type="button"
          onClick={() => {
            summary.current?.focus();
            if (disclosure.current) disclosure.current.open = false;
            clear();
          }}
        >
          清除日期
        </button>
      )}
    </fieldset>
  );
}

function CustomRangeForm<Bounds extends DateRange>({
  range,
  validateCustom,
  maxDays,
  apply,
}: {
  range: Bounds;
  validateCustom: (start: string, end: string) => Bounds | null;
  maxDays?: number;
  apply: (range: Bounds) => void;
}) {
  const id = useId();
  const end = useRef<HTMLInputElement>(null);
  const [error, setError] = useState(false);
  const helpId = `${id}-date-help`;
  return (
    <form
      className="date-fields"
      aria-label="自定义日期范围"
      onInput={() => setError(false)}
      onSubmit={(event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const bounds = validateCustom(
          String(fields.get('start') ?? ''),
          String(fields.get('end') ?? ''),
        );
        if (bounds) {
          setError(false);
          apply(bounds);
        } else {
          setError(true);
          end.current?.focus();
        }
      }}
    >
      <div>
        <label htmlFor={`${id}-start`}>开始日期</label>
        <input
          id={`${id}-start`}
          name="start"
          type="date"
          required={maxDays !== undefined}
          defaultValue={calendarDate(range.from)}
        />
      </div>
      <div>
        <label htmlFor={`${id}-end`}>结束日期</label>
        <input
          id={`${id}-end`}
          name="end"
          type="date"
          ref={end}
          required={maxDays !== undefined}
          defaultValue={calendarDate(range.to)}
          aria-invalid={error || undefined}
          aria-describedby={error || maxDays !== undefined ? helpId : undefined}
        />
      </div>
      <button className="ghost small" type="submit">
        应用日期
      </button>
      {(error || maxDays !== undefined) && (
        <p
          id={helpId}
          className={error ? 'danger small' : 'muted small'}
          role={error ? 'alert' : undefined}
        >
          {error && '请输入有效日期，结束日期须等于或晚于开始日期。'}
          {maxDays !== undefined && `日期范围最多 ${maxDays} 天。`}
        </p>
      )}
    </form>
  );
}
