#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
RemoteDesk APK 一键构建脚本（纯命令行 Android SDK 工具，不依赖 Gradle / Android Studio）。
用法：python build-apk.py

说明：Windows 版 aapt2 对非 ASCII 中文路径存在兼容问题（直接传 E:\\workbuddy数据\\... 会报
failed to open directory），因此所有参与原生工具读写的源码副本与中间产物都放在纯英文暂存目录
E:\\rd-apk-build 下执行，最终签名 APK 再复制回项目 out/ 目录；keystore 仍持久复用项目内文件。
"""
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ANDROID_DIR = Path(__file__).resolve().parent

# Android SDK / JDK 路径（可用环境变量覆盖）
JDK_BIN = Path(os.environ.get("RD_JDK_BIN", r"D:\安卓软件开发依赖\studio64\jbr\bin"))
BUILD_TOOLS = Path(os.environ.get("RD_BUILD_TOOLS", r"D:\安卓软件开发依赖\SDK目录\build-tools\36.0.0"))
ANDROID_JAR = Path(os.environ.get("RD_ANDROID_JAR", r"D:\安卓软件开发依赖\SDK目录\platforms\android-36.1\android.jar"))

JAVA = JDK_BIN / "java.exe"
JAVAC = JDK_BIN / "javac.exe"
KEYTOOL = JDK_BIN / "keytool.exe"
AAPT2 = BUILD_TOOLS / "aapt2.exe"
ZIPALIGN = BUILD_TOOLS / "zipalign.exe"
D8_JAR = BUILD_TOOLS / "lib" / "d8.jar"
APKSIGNER_JAR = BUILD_TOOLS / "lib" / "apksigner.jar"

# 纯英文 ASCII 暂存根目录（避免 aapt2 中文路径报错）
STAGE_ROOT = Path(os.environ.get("RD_STAGE_DIR", r"E:\rd-apk-build"))
STAGE_SRC = STAGE_ROOT / "src"   # 镜像工程目录（res / assets / src / AndroidManifest.xml）
WORK_DIR = STAGE_ROOT / "work"   # 中间产物目录

PACKAGE = "com.remotedesk.app"
VERSION_CODE = "7"
VERSION_NAME = "beta.0.0.7"
MIN_SDK = "29"
TARGET_SDK = "34"

KS_PATH = ANDROID_DIR / "keystore" / "remotedesk.jks"
KS_ALIAS = "remotedesk"
KS_PASS = "remotedesk123"

OUT_DIR = ANDROID_DIR / "out"
OUT_APK = OUT_DIR / f"RemoteDesk-{VERSION_NAME}.apk"


def decode_output(raw: bytes) -> str:
    if not raw:
        return ""
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("gbk", errors="replace")


def run(cmd, desc=""):
    print(f"\n>>> {desc or cmd[0]}", flush=True)
    cmd_str = [str(c) for c in cmd]
    print("    " + " ".join(f'"{c}"' if " " in c else c for c in cmd_str), flush=True)
    res = subprocess.run(cmd_str, capture_output=True)
    out = decode_output(res.stdout)
    err = decode_output(res.stderr)
    if out:
        print(out.rstrip(), flush=True)
    if err:
        # javac 的 source/target 8 警告、keytool 的 JKS 提示属预期
        print(err.rstrip(), file=sys.stderr, flush=True)
    if res.returncode != 0:
        raise RuntimeError(f"命令执行失败 (exit={res.returncode}): {cmd_str[0]}")
    return out


def ensure_icon():
    icon = ANDROID_DIR / "res" / "drawable" / "ic_launcher.png"
    if icon.exists():
        return
    icon.parent.mkdir(parents=True, exist_ok=True)
    from PIL import Image, ImageDraw
    S = 512
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # 圆角深色底
    d.rounded_rectangle([0, 0, S - 1, S - 1], radius=112, fill=(27, 27, 27, 255))
    # 青色显示器外框
    d.rounded_rectangle([92, 116, 420, 344], radius=28, outline=(56, 189, 248, 255), width=24)
    # 底座
    d.rectangle([236, 344, 276, 392], fill=(56, 189, 248, 255))
    d.rounded_rectangle([176, 392, 336, 412], radius=8, fill=(56, 189, 248, 255))
    # 双向远控箭头
    d.line([156, 230, 356, 230], fill=(56, 189, 248, 255), width=22)
    d.polygon([(132, 230), (176, 202), (176, 258)], fill=(56, 189, 248, 255))
    d.polygon([(380, 230), (336, 202), (336, 258)], fill=(56, 189, 248, 255))
    img.save(icon, "PNG")
    print(f"已生成图标: {icon}")


def ensure_keystore():
    KS_PATH.parent.mkdir(parents=True, exist_ok=True)
    if KS_PATH.exists():
        print(f"复用已有签名库: {KS_PATH}")
        return
    run([
        KEYTOOL, "-genkeypair", "-v",
        "-keystore", KS_PATH,
        "-alias", KS_ALIAS,
        "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000",
        "-storetype", "JKS",
        "-storepass", KS_PASS, "-keypass", KS_PASS,
        "-dname", "CN=RemoteDesk, OU=RemoteDesk, O=RemoteDesk, L=Beijing, ST=Beijing, C=CN",
    ], "生成 RSA 2048 自签名证书 keystore")


def prepare_stage():
    # 每次重建纯英文镜像，保证与项目目录最新内容（如覆盖后的 assets/index.html）一致
    if STAGE_SRC.exists():
        shutil.rmtree(STAGE_SRC)
    if WORK_DIR.exists():
        shutil.rmtree(WORK_DIR)
    STAGE_SRC.mkdir(parents=True, exist_ok=True)
    WORK_DIR.mkdir(parents=True, exist_ok=True)

    for name in ["res", "assets", "src"]:
        shutil.copytree(ANDROID_DIR / name, STAGE_SRC / name)
    shutil.copy2(ANDROID_DIR / "AndroidManifest.xml", STAGE_SRC / "AndroidManifest.xml")
    # keystore 复制一份到 ASCII 路径供 Java/工具使用
    stage_ks = STAGE_SRC / "remotedesk.jks"
    shutil.copy2(KS_PATH, stage_ks)
    return stage_ks


def main():
    for p in [JAVA, JAVAC, KEYTOOL, AAPT2, ZIPALIGN, D8_JAR, APKSIGNER_JAR, ANDROID_JAR]:
        if not p.exists():
            raise FileNotFoundError(f"缺少工具或依赖文件: {p}")
    if not (ANDROID_DIR / "assets" / "index.html").exists():
        raise FileNotFoundError("缺少 assets/index.html")

    run([AAPT2, "version"], "确认 aapt2 可运行")

    # 清理项目内旧 build 目录（历史遗留），图标与签名库保持幂等复用
    legacy_build = ANDROID_DIR / "build"
    if legacy_build.exists():
        shutil.rmtree(legacy_build)
    ensure_icon()
    ensure_keystore()
    stage_ks = prepare_stage()

    res_dir = STAGE_SRC / "res"
    assets_dir = STAGE_SRC / "assets"
    manifest = STAGE_SRC / "AndroidManifest.xml"
    res_zip = WORK_DIR / "compiled-res.zip"
    gen_dir = WORK_DIR / "gen"
    obj_dir = WORK_DIR / "obj"
    dex_dir = WORK_DIR / "dex"
    for d in [gen_dir, obj_dir, dex_dir, OUT_DIR]:
        d.mkdir(parents=True, exist_ok=True)

    # 1. aapt2 compile res
    run([AAPT2, "compile", "--dir", res_dir, "-o", res_zip], "aapt2 compile res")

    # 2. aapt2 link
    base_apk = WORK_DIR / "base.apk"
    run([
        AAPT2, "link",
        "-o", base_apk,
        "-I", ANDROID_JAR,
        "--manifest", manifest,
        "-A", assets_dir,
        "--java", gen_dir,
        "--min-sdk-version", MIN_SDK,
        "--target-sdk-version", TARGET_SDK,
        "--version-code", VERSION_CODE,
        "--version-name", VERSION_NAME,
        res_zip,
    ], "aapt2 link")

    # 3. javac (-source 8 -target 8)
    java_sources = sorted((STAGE_SRC / "src").rglob("*.java")) + sorted(gen_dir.rglob("*.java"))
    run([
        JAVAC, "-encoding", "UTF-8",
        "-source", "8", "-target", "8",
        "-bootclasspath", ANDROID_JAR,
        "-d", obj_dir,
    ] + java_sources, "javac 编译 Java 源码与 R.java")

    # 打包 class 为 jar 供 d8 输入（d8 不直接递归接收目录）
    classes_jar = WORK_DIR / "classes.jar"
    with zipfile.ZipFile(classes_jar, "w", zipfile.ZIP_DEFLATED) as zf:
        for cf in sorted(obj_dir.rglob("*.class")):
            zf.write(cf, cf.relative_to(obj_dir).as_posix())

    # 4. d8 -> classes.dex
    run([
        JAVA, "-cp", D8_JAR, "com.android.tools.r8.D8",
        "--lib", ANDROID_JAR,
        "--min-api", MIN_SDK,
        "--release",
        "--output", dex_dir,
        classes_jar,
    ], "d8 编译 dex")

    dex_file = dex_dir / "classes.dex"
    if not dex_file.exists():
        raise FileNotFoundError(f"d8 未生成 classes.dex: {dex_file}")

    # 5. 将 classes.dex 写入未签名 apk（剔除旧 classes.dex，保持 zip 结构）
    with_dex_apk = WORK_DIR / "unsigned-with-dex.apk"
    with zipfile.ZipFile(base_apk, "r") as zin, zipfile.ZipFile(with_dex_apk, "w") as zout:
        for item in zin.infolist():
            if item.filename == "classes.dex":
                continue
            data = zin.read(item.filename)
            # 保留原有压缩方式与元数据
            new_info = zipfile.ZipInfo(item.filename, date_time=item.date_time)
            new_info.compress_type = item.compress_type
            new_info.external_attr = item.external_attr
            zout.writestr(new_info, data)
        zout.writestr("classes.dex", dex_file.read_bytes(), compress_type=zipfile.ZIP_DEFLATED)

    # 6. zipalign -p 4
    aligned_apk = WORK_DIR / "aligned.apk"
    run([ZIPALIGN, "-f", "-p", "4", with_dex_apk, aligned_apk], "zipalign 对齐")

    # 7. apksigner sign (v1+v2+v3)，先输出到 ASCII 路径再复制回中文项目目录
    signed_stage_apk = WORK_DIR / "RemoteDesk-signed.apk"
    run([
        JAVA, "-cp", APKSIGNER_JAR, "com.android.apksigner.ApkSignerTool",
        "sign",
        "--ks", stage_ks,
        "--ks-key-alias", KS_ALIAS,
        "--ks-pass", f"pass:{KS_PASS}",
        "--key-pass", f"pass:{KS_PASS}",
        "--v1-signing-enabled", "true",
        "--v2-signing-enabled", "true",
        "--v3-signing-enabled", "true",
        "--out", signed_stage_apk,
        aligned_apk,
    ], "apksigner 签名 (v1+v2+v3)")

    # 8. 自检（aapt2 读取 ASCII 暂存副本）
    # 注：minSdk=29 时 apksigner 默认 verify 只按平台最高适用方案(v3)报告 true；
    # 额外按各方案生效的 API 区间分别 verify，断言 v1/v2/v3 全部通过。
    run([
        JAVA, "-cp", APKSIGNER_JAR, "com.android.apksigner.ApkSignerTool",
        "verify", "--verbose", "--print-certs", signed_stage_apk,
    ], "apksigner verify --verbose --print-certs")

    scheme_checks = [
        ("v1", "21", "23", "Verified using v1 scheme (JAR signing): true"),
        ("v2", "24", "27", "Verified using v2 scheme (APK Signature Scheme v2): true"),
        ("v3", "28", "34", "Verified using v3 scheme (APK Signature Scheme v3): true"),
    ]
    for label, min_api, max_api, expect in scheme_checks:
        out = run([
            JAVA, "-cp", APKSIGNER_JAR, "com.android.apksigner.ApkSignerTool",
            "verify", "--verbose", "--min-sdk-version", min_api, "--max-sdk-version", max_api,
            signed_stage_apk,
        ], f"apksigner verify {label} 方案 (API {min_api}~{max_api})")
        if expect not in out:
            raise RuntimeError(f"签名校验未通过 {label}: 期望 '{expect}'，实际输出:\n{out}")

    badging = run([AAPT2, "dump", "badging", signed_stage_apk], "aapt2 dump badging")
    for token in [
        "name='com.remotedesk.app'", "versionCode='7'", "versionName='beta.0.0.7'",
        "minSdkVersion:'29'", "targetSdkVersion:'34'", "application-label:'RemoteDesk'",
    ]:
        if token not in badging:
            raise RuntimeError(f"aapt2 badging 缺少预期字段: {token}")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    shutil.copy2(signed_stage_apk, OUT_APK)

    size = OUT_APK.stat().st_size
    print(f"\n[OK] 构建成功: {OUT_APK}")
    print(f"     文件大小: {size} bytes ({size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
