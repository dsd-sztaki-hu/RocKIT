// ******************************************************************************************
// Copyright (C) 2025-2026 SZTAKI, Department of Distributed Systems (https://dsd.sztaki.hu).
//
// SPDX-License-Identifier: Apache-2.0
// ******************************************************************************************

import { ContainerModule } from 'inversify'
import { ConnectionHandler, JsonRpcConnectionHandler } from '@theia/core/lib/common/messaging'
import { BackendApplicationContribution } from '@theia/core/lib/node/backend-application'
import {
  NativeAgentClient,
  NativeAgentServer,
  NATIVE_AGENT_SERVICE_PATH,
} from '../common/native-agent-protocol'
import { NativeAgentServiceImpl } from './native-agent-service-impl'

export default new ContainerModule((bind) => {
  bind(NativeAgentServer).to(NativeAgentServiceImpl).inSingletonScope()
  // Tear down agent child processes when the backend shuts down.
  bind(BackendApplicationContribution).toService(NativeAgentServer)
  bind(ConnectionHandler)
    .toDynamicValue((ctx) =>
      new JsonRpcConnectionHandler<NativeAgentClient>(NATIVE_AGENT_SERVICE_PATH, (client) => {
        const service = ctx.container.get<NativeAgentServer>(NativeAgentServer)
        service.setClient(client)
        return service
      }),
    )
    .inSingletonScope()
})
