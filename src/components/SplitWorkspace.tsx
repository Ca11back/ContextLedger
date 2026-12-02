import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  clampWorkspaceWidth,
  WORKSPACE_DIVIDER_WIDTH,
  type WorkspaceTab,
  workspaceWidthRange,
} from '../client/workspace-width';

const keyboardStep = 24;
const dividerHelp = '使用左右方向键调整宽度，Home 和 End 调到边界，按回车或双击恢复默认。';

function storageKey(tab: WorkspaceTab) {
  return `cl.workspace-list-width.${tab}`;
}

function readWidth(tab: WorkspaceTab) {
  try {
    const width = Number(window.localStorage.getItem(storageKey(tab)));
    return Number.isSafeInteger(width) && width > 0 ? width : null;
  } catch {
    return null;
  }
}

type ResizePointer = {
  tab: WorkspaceTab;
  id: number;
  handle: HTMLHRElement;
  startX: number;
  startWidth: number;
};

export function SplitWorkspace({
  tab,
  list,
  children,
}: {
  tab: WorkspaceTab;
  list: ReactNode;
  children: ReactNode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const listId = useId();
  const pointer = useRef<ResizePointer | null>(null);
  const [size, setSize] = useState({ container: 0, viewport: 0 });
  const [preferred, setPreferred] = useState(() => ({
    conversations: readWidth('conversations'),
    requests: readWidth('requests'),
  }));
  const [preview, setPreview] = useState<{ tab: WorkspaceTab; width: number } | null>(null);
  const activePreview = preview?.tab === tab ? preview.width : null;
  const range = workspaceWidthRange(tab, size.container, size.viewport);
  const width = clampWorkspaceWidth(activePreview ?? preferred[tab] ?? range.defaultWidth, range);

  const clearResize = useCallback(() => {
    const active = pointer.current;
    if (!active) return;
    pointer.current = null;
    setPreview(null);
    if (active.handle.hasPointerCapture(active.id)) active.handle.releasePointerCapture(active.id);
  }, []);

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const measure = () => {
      const containerWidth = element.clientWidth;
      const viewport = window.innerWidth;
      setSize((previous) =>
        previous.container === containerWidth && previous.viewport === viewport
          ? previous
          : { container: containerWidth, viewport },
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener('resize', measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  useLayoutEffect(() => {
    const active = pointer.current;
    if (active && active.tab !== tab) clearResize();
  }, [tab, clearResize]);

  const save = (next: number | null) => {
    setPreferred((previous) => ({ ...previous, [tab]: next }));
    try {
      if (next === null) window.localStorage.removeItem(storageKey(tab));
      else window.localStorage.setItem(storageKey(tab), String(next));
    } catch {
      // Keep the width in memory when browser storage is unavailable.
    }
  };

  const beginResize = (event: PointerEvent<HTMLHRElement>) => {
    if (!event.isPrimary || event.button !== 0 || range.min === range.max) return;
    const handle = event.currentTarget;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(event.pointerId);
    pointer.current = {
      tab,
      id: event.pointerId,
      handle,
      startX: event.clientX,
      startWidth: width,
    };
    setPreview({ tab, width });
  };

  const resize = (event: PointerEvent<HTMLHRElement>) => {
    const active = pointer.current;
    if (active?.id !== event.pointerId) return;
    const next = widthAtPointer(event, active);
    if (next !== activePreview) setPreview({ tab, width: next });
  };

  const widthAtPointer = (event: PointerEvent<HTMLHRElement>, active: ResizePointer) =>
    clampWorkspaceWidth(Math.round(active.startWidth + event.clientX - active.startX), range);

  const cancelResize = (event: PointerEvent<HTMLHRElement>) => {
    if (pointer.current?.id === event.pointerId) clearResize();
  };

  const finishResize = (event: PointerEvent<HTMLHRElement>) => {
    const active = pointer.current;
    if (active?.id !== event.pointerId) return;
    const next = widthAtPointer(event, active);
    if (next !== active.startWidth) save(next);
    clearResize();
  };

  const resizeWithKeys = (event: KeyboardEvent<HTMLHRElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    if (pointer.current) {
      if (event.key === 'Escape') {
        event.preventDefault();
        clearResize();
      }
      return;
    }
    let next: number | null;
    switch (event.key) {
      case 'ArrowLeft':
        next = Math.max(range.min, width - keyboardStep);
        break;
      case 'ArrowRight':
        next = Math.min(range.max, width + keyboardStep);
        break;
      case 'Home':
        next = range.min;
        break;
      case 'End':
        next = range.max;
        break;
      case 'Enter':
        next = null;
        break;
      default:
        return;
    }
    event.preventDefault();
    if (next !== width) save(next);
  };

  return (
    <div
      ref={container}
      className="main"
      data-resizing={activePreview !== null || undefined}
      style={{ gridTemplateColumns: `${width}px ${WORKSPACE_DIVIDER_WIDTH}px minmax(0, 1fr)` }}
    >
      <div className="workspace-list-pane" id={listId}>
        {list}
      </div>
      <hr
        className="workspace-divider"
        tabIndex={0}
        aria-label={tab === 'requests' ? '请求列表宽度' : '会话列表宽度'}
        aria-description={dividerHelp}
        aria-controls={listId}
        aria-orientation="vertical"
        aria-valuemin={range.min}
        aria-valuemax={range.max}
        aria-valuenow={width}
        aria-valuetext={`${width} 像素`}
        title={dividerHelp}
        onPointerDown={beginResize}
        onPointerMove={resize}
        onPointerUp={finishResize}
        onPointerCancel={cancelResize}
        onLostPointerCapture={cancelResize}
        onKeyDown={resizeWithKeys}
        onDoubleClick={() => save(null)}
      />
      {children}
    </div>
  );
}
