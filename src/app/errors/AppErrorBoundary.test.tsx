import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { AppErrorBoundary } from './AppErrorBoundary';

function BrokenView(): ReactNode {
  throw new Error('SQL select * from app_private.command_deduplication');
}

describe('AppErrorBoundary', () => {
  it('shows a safe recovery screen without rendering the raw error', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // Already reloaded in this tab a moment ago: the screen stays.
    sessionStorage.setItem('tuenhi:render-recovery', String(Date.now()));

    render(
      <AppErrorBoundary>
        <BrokenView />
      </AppErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Ứng dụng gặp sự cố khi hiển thị trang',
    );
    expect(
      screen.getByRole('button', { name: 'Tải lại ứng dụng' }),
    ).toBeVisible();
    expect(
      screen.queryByText(/app_private|select \*/i),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/Mã lỗi: Error/)).toBeVisible();
  });

  it('reloads once on a render failure, then keeps the screen', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reload = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({
      ...window.location,
      reload,
    });
    sessionStorage.clear();
    const first = render(
      <AppErrorBoundary>
        <BrokenView />
      </AppErrorBoundary>,
    );
    first.unmount();
    render(
      <AppErrorBoundary>
        <BrokenView />
      </AppErrorBoundary>,
    );
    return vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
  });
});
