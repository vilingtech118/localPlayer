# Lecteur — 本地音视频播放器（PWA）

给 iPhone 用的离线播放器。文件复制到 app 自己的存储里（IndexedDB），不会上传到任何地方。

## 发布（GitHub Pages）
1. 仓库 Settings → Pages → Source: `Deploy from a branch`，Branch: `main` / `/ (root)`。
2. 几分钟后打开 `https://<用户名>.github.io/<仓库名>/`。

## 装到 iPhone
Safari 打开上面的网址 → 分享 → 「添加到主屏幕」。之后从主屏幕图标打开（全屏，离线可用）。

## 儿童模式
「Détails」→「Activer le mode enfant」。隐藏：添加文件、删除、速度、Détails 页；按钮变大。
退出：**长按左上角的 logo 3 秒**，再回答一道乘法题。

## 锁屏后台听
- 音频文件：锁屏后继续播放，锁屏界面可以控制。
- 视频：点「Écouter」只播声音，锁屏后继续。如果视频正在播放时锁屏，app 会自动切换成只播声音，解锁后再切回视频。
- 用了 Safari 17+ 的 `navigator.audioSession.type = 'playback'`：静音开关打开时也有声音。

## 更新
改完文件后把 `sw.js` 里的 `VERSION` 加一（`v1` → `v2`），否则 iPhone 会一直用缓存的旧版本。

## 限制（iOS）
- 音量只能用手机侧键调（iOS 不允许网页改音量），所以只有静音按钮。
- 视频画面在后台一定会被 iOS 停掉，所以后台只能听声音（见上面「锁屏后台听」）。
- 能播放的格式由 iPhone 决定：MP4/MOV/M4A/MP3/WAV/AAC 没问题；MKV、WebM 视频通常不行。
- 存储空间取决于 iPhone 剩余空间；超过 7 天不打开的网站数据 iOS 可能清理（主屏幕 app 一般不会）。
