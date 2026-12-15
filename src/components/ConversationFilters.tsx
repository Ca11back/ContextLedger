import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  appliedConversationFilters,
  conversationKinds,
  costSortLabel,
} from '../client/conversation-filters';
import { customDates } from '../client/dates';
import { type AppSearch, hasFilters, validateAppSearch } from '../client/search';
import { DateRangePicker } from './DateRangePicker';
import { Icon } from './Icon';

export function ConversationFilters({ search }: { search: AppSearch }) {
  const navigate = useNavigate({ from: '/' });
  const [open, setOpen] = useState(false);
  const controls = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  const id = useId();
  const filters = appliedConversationFilters(search);

  const change = (fields: Partial<AppSearch>) =>
    void navigate({ search: (current) => validateAppSearch({ ...current, ...fields }) });
  const clearDate = () => change({ from: undefined, to: undefined });

  const close = useCallback((restoreFocus = false) => {
    if (restoreFocus && panel.current?.contains(document.activeElement)) {
      trigger.current?.focus({ preventScroll: true });
    }
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && !controls.current?.contains(event.target)) close();
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        !(event.target instanceof Node) ||
        !controls.current?.contains(event.target)
      )
        return;
      if (
        event.target instanceof HTMLInputElement &&
        event.target.type === 'date' &&
        CSS.supports('selector(:open)') &&
        event.target.matches(':open')
      )
        return;
      event.preventDefault();
      close(true);
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside);
      document.removeEventListener('keydown', dismissOnEscape);
    };
  }, [close, open]);

  return (
    <div
      className="conversation-filter-controls"
      data-editing-conversation-filters={open || undefined}
      ref={controls}
    >
      <div className="conversation-index-toolbar">
        <h2>
          <Icon name="sessions" size={15} />
          {search.sort === 'cost' ? '按费用排序' : '最近会话'}
        </h2>
        {search.from === undefined && search.to === undefined && (
          <p className="muted small">全部时间</p>
        )}
        <button
          className="workspace-disclosure conversation-filter-trigger"
          type="button"
          aria-controls={id}
          aria-expanded={open}
          ref={trigger}
          data-filtered={hasFilters(search) || undefined}
          onClick={() => (open ? close() : setOpen(true))}
        >
          <Icon name="filter" size={14} />
          筛选与排序
        </button>
      </div>
      <section
        id={id}
        ref={panel}
        hidden={!open}
        aria-label="会话筛选与排序"
        className="conversation-filter-panel"
      >
        <DateRangePicker
          range={search}
          validateCustom={customDates}
          apply={change}
          clear={clearDate}
          showClear={false}
          showLegend
        />
        <fieldset>
          <legend>会话类型</legend>
          {conversationKinds.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              className="chip"
              aria-pressed={search.kind === value}
              onClick={() => change({ kind: search.kind === value ? undefined : value })}
            >
              {label}
            </button>
          ))}
        </fieldset>
        <fieldset>
          <legend>排序方式</legend>
          <button
            type="button"
            className="chip"
            aria-pressed={search.sort === undefined}
            onClick={() => change({ sort: undefined })}
          >
            最近活跃
          </button>
          <button
            type="button"
            className="chip"
            aria-description="按已知费用额度排序，全部未知的会话排在最后。"
            aria-pressed={search.sort === 'cost'}
            onClick={() => change({ sort: 'cost' })}
          >
            {costSortLabel}
          </button>
        </fieldset>
        {filters.length > 0 && (
          <button
            type="button"
            className="link small clear-conversation-filters"
            onClick={(event) => {
              if (event.currentTarget === document.activeElement)
                trigger.current?.focus({ preventScroll: true });
              void navigate({
                search: ({ tab, c, t, r }) => validateAppSearch({ tab, c, t, r }),
              });
            }}
          >
            清除全部
          </button>
        )}
      </section>
      {filters.length > 0 && (
        <ul className="applied-conversation-filters" aria-label="已应用的会话筛选和排序">
          {filters.map(({ key, label, detail, remove }) => (
            <li key={key}>
              <button
                type="button"
                className="applied-conversation-filter"
                aria-label={`移除${label}${detail ? `（${detail}）` : ''}`}
                title={detail ? `${label}（${detail}）` : label}
                onClick={(event) => {
                  if (event.currentTarget === document.activeElement) {
                    const item = event.currentTarget.parentElement;
                    const neighbor = item?.nextElementSibling ?? item?.previousElementSibling;
                    (neighbor?.querySelector('button') ?? trigger.current)?.focus({
                      preventScroll: true,
                    });
                  }
                  change(remove);
                }}
              >
                <span>{label}</span>
                <span aria-hidden="true">×</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
