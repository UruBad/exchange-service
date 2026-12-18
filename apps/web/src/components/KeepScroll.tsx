import { Component, createRef, type ReactNode } from 'react';

type Anchor = { row: Element; top: number } | null;

/**
 * Rows added above the visible part do not move it. A class, because only getSnapshotBeforeUpdate
 * sees the page before the change; the browser's own anchoring does not work for table rows.
 */
export class KeepScroll extends Component<{ children: ReactNode }> {
  private readonly box = createRef<HTMLDivElement>();

  override getSnapshotBeforeUpdate(): Anchor {
    if (window.scrollY === 0) return null; // at the top, new rows should be seen
    for (const row of this.box.current?.querySelectorAll('tbody tr') ?? []) {
      const { top, bottom } = row.getBoundingClientRect();
      if (bottom > 0) return { row, top };
    }
    return null;
  }

  override componentDidUpdate(_props: unknown, _state: unknown, anchor: Anchor) {
    if (!anchor?.row.isConnected) return;
    const shift = anchor.row.getBoundingClientRect().top - anchor.top;
    if (shift !== 0) window.scrollBy(0, shift);
  }

  override render() {
    return (
      <div ref={this.box} className="keep-scroll">
        {this.props.children}
      </div>
    );
  }
}
