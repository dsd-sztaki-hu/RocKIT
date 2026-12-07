// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { ContainerModule } from '@theia/core/shared/inversify';
import { GlobalEntityLibraryWidget } from './global-entity-library-widget';
import { GlobalEntityLibraryContribution } from './global-entity-library-contribution';
import { bindViewContribution, FrontendApplicationContribution, WidgetFactory } from '@theia/core/lib/browser';
import { GlobalEntityLibraryStore } from './global-entity-library-store';
import { GlobalEntityMappingStore } from './global-entity-mapping-store';
import { GlobalEntityLibraryService } from './global-entity-library-service';
import { GlobalEntityImportSettings } from './global-entity-import-settings';

import '../../src/browser/style/index.css';

export default new ContainerModule(bind => {
    bindViewContribution(bind, GlobalEntityLibraryContribution);
    bind(FrontendApplicationContribution).toService(GlobalEntityLibraryContribution);
    bind(GlobalEntityLibraryWidget).toSelf();
    bind(GlobalEntityLibraryStore).toSelf().inSingletonScope();
    bind(GlobalEntityMappingStore).toSelf().inSingletonScope();
    bind(GlobalEntityImportSettings).toSelf().inSingletonScope();
    bind(GlobalEntityLibraryService).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(GlobalEntityLibraryService);
    bind(WidgetFactory).toDynamicValue(ctx => ({
        id: GlobalEntityLibraryWidget.ID,
        createWidget: () => ctx.container.get<GlobalEntityLibraryWidget>(GlobalEntityLibraryWidget)
    })).inSingletonScope();
});
