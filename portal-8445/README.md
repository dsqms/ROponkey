# 主站门户（8445）

一个静态门户页 + 中文字体资源（LXGW WenKai 等），用作文档/入口/展示页。

```
portal-8445/
├── index.html          单文件页面（内联样式，无构建）
└── fonts/
    ├── yr-fonts.css    字体声明
    ├── lxgwwenkai-regular.css
    └── files/          199 个 woff2 分片
```

## 本地预览

```bash
python3 -m http.server 8080 -d portal-8445
# 打开 http://localhost:8080
```

## 说明

- 页面依赖 `fonts/` 相对路径，**不要拆开目录**
- 字体为 OFL 许可，见 `../art/NOTICE-fonts.md`
- 页面本身不含任何服务端逻辑，可放在任意静态托管
