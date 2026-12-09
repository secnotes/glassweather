# GlassWeather v0.3.0 — Release Notes

**English | [中文](#中文版)**

A feature release: the wind and humidity cards open into detail modals, and the 30-year history cards now chart every year on this date. Four robustness fixes ride along.

## Highlights

- **Wind & humidity detail modals** — click the wind card for a 48-hour speed curve (past 24h solid + next 24h dashed) with a gust envelope, a 24h wind-direction rose, and the 48h gust peak with its time of day; click the humidity card for a 48h humidity curve with level bands, dew point, visibility and 24h stats. Both charts track the pointer with a live readout.
- **Per-year history charts** — click any of the 30-year history cards (rainy days / max precipitation / highest / lowest temperature) for a bar/line chart of every year on this date, with a keyboard-accessible table view as the accessibility counterpart; hover or arrow-key any year for its exact values.
- **"Today" reference column** — the history charts add a distinct right-hand column for today's readings, so you can see at a glance where today sits against 30 years of history.
- **Robustness fixes** — stale city responses can no longer render under the wrong city; API error responses are never cached (weather and air quality); when browser storage quota fills up, the oldest city caches are evicted instead of failing silently; the tray popup guards against short daily arrays.

Full changes since v0.2.2: wind/humidity detail modals (48h charts, gust peak, direction rose), clickable 30-year per-year history charts with today column and table view, now-marker lines and live readouts in the new modals, archive cache top-up, stale-city data discarded, no caching of API errors, silent refresh unblocked, localStorage quota eviction, AQI response validation, tray tomorrow-row guard, CI version-drift checks, tauri.conf.json version field removed (Cargo.toml is now the single source of truth).

---

<a id="中文版"></a>

# GlassWeather v0.3.0 — 发布说明

功能版本：风力与湿度卡片点开详情模态，30 年历史卡片新增逐年图表。附带四项健壮性修复。

## 亮点

- **风力 / 湿度详情模态**——点风力卡看 48 小时风速曲线（过去 24 小时实线 + 未来 24 小时虚线）+ 阵风包络 + 24 小时风向罗盘 + 48 小时内最大阵风及其发生时刻；点湿度卡看 48 小时湿度曲线（等级色带）+ 露点、能见度与 24 小时统计。两图均支持指针悬停实时读数。
- **逐年历史图表**——点 30 年今日天气任意卡片（降水天数 / 最大降水 / 最高 / 最低温度）查看该日期逐年柱状/折线图，附带键盘可达的数据表格视图（图表的无障碍对等物）；悬停或方向键查看任意年份的精确数值。
- **「今天」参考列**——历史图表右端新增今天实况参考列，一眼对比今天在 30 年历史中的位置。
- **健壮性修复**——旧城市的迟到响应不再渲染到新城市标题下；API 错误响应一律不进缓存（天气与空气质量）；浏览器存储配额写满时按最旧淘汰城市缓存而非静默失效；托盘弹窗对预报数据不足的边角情况加防护。

自 v0.2.2 以来的完整变更：风力/湿度详情模态（48 小时曲线、阵风峰值、风向罗盘）、30 年逐年历史图表（今天参考列 + 表格视图）、新模态中的现在标记线与实时读数、归档缓存补拉、丢弃过期城市数据、API 错误不缓存、解除静默刷新阻塞、localStorage 配额淘汰、空气质量响应校验、托盘明日行判空、CI 版本漂移校验、tauri.conf.json 移除 version 字段（Cargo.toml 成为唯一真相源）。
