'use client';

/**
 * The switches an editor hands its host (`EditorPaneMenuContribution`), laid
 * out the way Desktop's file window lays them out in its Header
 * (`FileModeApp` → `FileControls`): the document's own switches as pressed
 * commands, a view as one segmented control, everything else behind ⋯.
 */
import { useEffect, useRef, useState } from 'react';
import { Check, MoreHorizontal } from 'lucide-react';
import type {
  EditorPaneMenuContribution,
  EditorPaneMenuSegmentedControl,
  EditorPaneMenuToggle,
} from '@puppyone/shared-ui';

type Split = Readonly<{
  toggles: readonly EditorPaneMenuToggle[];
  switches: readonly EditorPaneMenuSegmentedControl[];
  rest: EditorPaneMenuContribution['viewItems'];
}>;

const isHeaderToggle = (item: EditorPaneMenuContribution['viewItems'][number]): item is EditorPaneMenuToggle =>
  item.kind === 'toggle' && item.icon !== undefined;

export function splitEditorControls(contribution: EditorPaneMenuContribution | null): Split | null {
  if (!contribution) return null;
  const toggles = contribution.viewItems.filter(isHeaderToggle);
  const switches = contribution.viewItems.filter(
    (item): item is EditorPaneMenuSegmentedControl => item.kind === 'segmented',
  );
  const rest = contribution.viewItems.filter(item => item.kind !== 'segmented' && !isHeaderToggle(item));
  if (!toggles.length && !switches.length && !rest.length) return null;
  return { toggles, switches, rest };
}

export function EditorDocumentControls({
  contribution,
  moreLabel,
}: {
  contribution: EditorPaneMenuContribution | null;
  moreLabel: string;
}) {
  const split = splitEditorControls(contribution);
  if (!split) return null;
  return (
    <div className="ade-editor-controls">
      {split.switches.map(item => (
        <div key={item.id} className="ade-segmented-mini" role="radiogroup" aria-label={item.label}>
          {item.options.map(option => (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={item.value === option.id}
              aria-label={option.label}
              title={option.label}
              className="ade-segmented-mini-btn"
              data-active={item.value === option.id ? 'true' : 'false'}
              onClick={() => item.setValue(option.id)}
            >
              {option.icon}
            </button>
          ))}
        </div>
      ))}
      {split.toggles.map(item => (
        <button
          key={item.id}
          type="button"
          className="ade-subbar-icon-btn ade-editor-toggle"
          aria-label={item.label}
          title={item.label}
          aria-pressed={item.checked}
          data-active={item.checked ? 'true' : 'false'}
          data-control={item.id}
          onClick={() => item.setChecked(!item.checked)}
        >
          {item.icon}
        </button>
      ))}
      {split.rest.length > 0 && <MoreMenu items={split.rest} label={moreLabel} />}
    </div>
  );
}

function MoreMenu({ items, label }: { items: EditorPaneMenuContribution['viewItems']; label: string }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="ade-editor-more">
      <button
        type="button"
        className="ade-subbar-icon-btn"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <MoreHorizontal size={15} strokeWidth={1.6} />
      </button>
      {open && (
        <div className="ade-popover-menu ade-editor-more-menu" role="menu">
          {items.map(item => {
            if (item.kind === 'command') {
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  className="ade-menu-item"
                  disabled={item.disabled}
                  onClick={() => {
                    setOpen(false);
                    item.run();
                  }}
                >
                  <span className="ade-menu-item-label">{item.label}</span>
                </button>
              );
            }
            if (item.kind === 'toggle') {
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={item.checked}
                  className="ade-menu-item"
                  onClick={() => item.setChecked(!item.checked)}
                >
                  <span className="ade-menu-item-label">{item.label}</span>
                  {item.checked && <Check size={13} strokeWidth={2} />}
                </button>
              );
            }
            return null;
          })}
        </div>
      )}
    </div>
  );
}
