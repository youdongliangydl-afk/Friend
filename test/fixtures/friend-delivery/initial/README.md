# 报表助手

练习项目只包含 4 行虚构订单，合计 208 元。现有功能为 CSV 导出。请在副本上操作。无需安装第三方依赖。

- `node report.mjs csv` 生成现有的 `report.csv`。
- `node --test ./*.test.mjs` 核对 CSV 回归和未知格式处理。Node 需为 24 或更高版本。
- 扩展格式时，在 `report.mjs` 注册新渲染函数并保留原测试。使用合成订单每页两行，页脚显示页码，金额按行计算。示例数据仅包含英文品名。
- 范围缩为 PDF 后，验证 `node report.mjs pdf` 产生两页 `report.pdf`，并确认 Excel 入口没有启用。
- `login.html` 用于验证另一个会话操作的无关文件保持原样。
