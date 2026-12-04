import { Component, type ReactNode } from 'react';
import { BUILD_ID } from '../bootstrap/app-update';
import {
  recoverAssetLoadOnce,
  recoverRenderFailureOnce,
  safeErrorCode,
} from '../bootstrap/fresh-reload';
import { SafeErrorScreen } from './SafeErrorScreen';

export class AppErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean; code: string | null }
> {
  state = { failed: false, code: null as string | null };

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, code: safeErrorCode(error) };
  }

  componentDidCatch(error: unknown) {
    // Deliberately local-only: this phase does not send error telemetry.
    // A missing build file or a failed render reloads once from the network.
    if (!recoverAssetLoadOnce(error)) recoverRenderFailureOnce();
  }

  render() {
    return this.state.failed ? (
      <SafeErrorScreen
        detail={`Mã lỗi: ${this.state.code ?? 'Unknown'} · ${BUILD_ID}`}
      />
    ) : (
      this.props.children
    );
  }
}
