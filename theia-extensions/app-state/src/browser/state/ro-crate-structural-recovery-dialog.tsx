// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog'
import { nls } from '@theia/core/lib/common/nls'
import { Message } from '@lumino/messaging'
import * as React from '@theia/core/shared/react'
import type { RoCrateRepairPlan } from '../../common/ro-crate-repair-plan'
import {
    buildRoCrateRecoveryDialogModel,
    type RoCrateRecoveryChoice,
} from '../../common/ro-crate-recovery-dialog-model'

/** Collects a recovery choice. The caller performs any file operation afterward. */
export class RoCrateStructuralRecoveryDialog extends ReactDialog<RoCrateRecoveryChoice> {
    private readonly model
    private readonly applyButton?: HTMLButtonElement
    private readonly openJsonButton: HTMLButtonElement
    private readonly regenerateButton: HTMLButtonElement
    private selectedChoice: RoCrateRecoveryChoice = 'close'

    constructor(plans: RoCrateRepairPlan[]) {
        super({
            title: nls.localize('rockit/appState/structuralRecovery/title', 'Repair RO-Crate metadata'),
            maxWidth: 680,
        })
        this.model = buildRoCrateRecoveryDialogModel(plans)
        if (this.model.canApply) {
            this.applyButton = this.appendButton(
                nls.localize('rockit/appState/structuralRecovery/apply', 'Apply proposed repair'), true,
            )
        }
        this.openJsonButton = this.appendButton(
            nls.localize('rockit/appState/structuralRecovery/openJson', 'Open metadata JSON'), false,
        )
        this.regenerateButton = this.appendButton(
            nls.localize('rockit/appState/structuralRecovery/regenerate', 'Regenerate from workspace'), false,
        )
        this.regenerateButton.disabled = !this.model.canRegenerate
        this.appendCloseButton(nls.localize('rockit/appState/structuralRecovery/close', 'Close'))
    }

    get value(): RoCrateRecoveryChoice {
        return this.selectedChoice
    }

    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg)
        if (this.applyButton) {
            this.addAction(this.applyButton, () => { void this.choose('apply-repair') }, 'click')
        }
        this.addAction(this.openJsonButton, () => { void this.choose('open-json') }, 'click')
        this.addAction(this.regenerateButton, () => { void this.choose('regenerate') }, 'click')
    }

    private async choose(choice: RoCrateRecoveryChoice): Promise<void> {
        this.selectedChoice = choice
        await super.accept()
    }

    protected render(): React.ReactNode {
        return (
            <div style={{ maxWidth: 660 }}>
                <p>{nls.localize(
                    'rockit/appState/structuralRecovery/explanation',
                    'The metadata file is missing structural information. Review the proposed changes before choosing how to proceed.',
                )}</p>
                {this.model.proposedChanges.map((change) => (
                    <section key={change.target}>
                        <strong>{nls.localize(
                            'rockit/appState/structuralRecovery/proposed',
                            'Proposed {0}:', change.target,
                        )}</strong>
                        <pre style={{ maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                            {JSON.stringify(change.value, null, 2)}
                        </pre>
                    </section>
                ))}
                {this.model.warnings.length > 0 && (
                    <section>
                        <strong>{nls.localize('rockit/appState/structuralRecovery/warnings', 'Review before repairing:')}</strong>
                        <ul>{this.model.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
                    </section>
                )}
                {this.model.manualReasons.length > 0 && (
                    <section>
                        <strong>{nls.localize('rockit/appState/structuralRecovery/manual', 'Manual review needed:')}</strong>
                        <ul>{this.model.manualReasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
                    </section>
                )}
                {!this.model.canApply && <p>{nls.localize(
                    'rockit/appState/structuralRecovery/noAutomaticRepair',
                    'RocKIT cannot safely apply the proposed repair. Open the JSON to repair it manually, or choose regeneration.',
                )}</p>}
                <p>{nls.localize(
                    'rockit/appState/structuralRecovery/regenerateWarning',
                    'Regeneration replaces existing metadata with a new crate built from workspace files. Descriptions and relationships may be lost.',
                )}</p>
            </div>
        )
    }
}
