// Copyright (C) 2026 SZTAKI. SPDX-License-Identifier: Apache-2.0

import type { FrontendApplication, FrontendApplicationContribution } from '@theia/core/lib/browser'
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state'
import type { Disposable } from '@theia/core/lib/common/disposable'
import { inject, injectable } from '@theia/core/shared/inversify'

@injectable()
export class StartupResizeContribution implements FrontendApplicationContribution {
  @inject(FrontendApplicationStateService)
  protected readonly stateService: FrontendApplicationStateService

  private resizeListener?: () => void
  private stateListener?: Disposable

  onStart(app: FrontendApplication): void {
    // Core installs its resize listener after layout restoration and the preload
    // animation. Cover window resizes while those asynchronous steps are running.
    this.resizeListener = () => app.shell.update()
    window.addEventListener('resize', this.resizeListener)
    this.stateListener = this.stateService.onStateChanged((state) => {
      if (state === 'ready') {
        app.shell.update()
        this.onStop()
      }
    })
  }

  onStop(): void {
    if (this.resizeListener) {
      window.removeEventListener('resize', this.resizeListener)
      this.resizeListener = undefined
    }
    this.stateListener?.dispose()
    this.stateListener = undefined
  }
}
