export interface QqModelProviderInfo {
  id: string
  name: string
}

export interface QqModelOption {
  provider: string
  id: string
  name: string
  description?: string
}

export interface QqEffortOption {
  id: string
  name: string
  description?: string
}

/** 一次目录快照。`available=false` 时前端必须禁用保存，不能拿「上次保存值」当有效值用。 */
export interface QqModelCatalogView {
  available: boolean
  error?: string
  providers: QqModelProviderInfo[]
  models: QqModelOption[]
  efforts: QqEffortOption[]
  defaultEffort?: string
}

export interface QqModelSelectionInput {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface QqModelCatalog {
  /** 全量目录快照。宿主没有 llm 服务或目录抛错时返回 `available:false`，不抛。 */
  view: () => Promise<QqModelCatalogView>
  /** 单个 provider/model 的档位。模型没有档位时返回 `notOffered:true`。 */
  efforts: (provider: string, model: string) => Promise<QqModelEffortsView>
  /** 保存前校验：返回 `null` 表示通过，否则返回给用户看的中文原因。 */
  validate: (selection: QqModelSelectionInput) => Promise<string | null>
}

export interface QqModelEffortsView {
  available: boolean
  notOffered: boolean
  error?: string
  efforts: QqEffortOption[]
  defaultEffort?: string
}
