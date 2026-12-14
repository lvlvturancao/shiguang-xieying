"""单次模式：把普通图片、RAW、HEIC 或视频封面转成浏览器可显示的 JPEG。

常驻服务（server.mjs 的进程池）走 preview_worker.py；这里只是同一套解码逻辑的命令行入口，
用于进程池不可用时的回退，以及手工排查单张素材。
"""
import sys

from preview_worker import handle

if __name__ == '__main__':
    if len(sys.argv) < 3:
        raise SystemExit('用法: media_preview.py <源文件> <输出文件> [帧序号] [最长边]')
    try:
        handle({
            'src': sys.argv[1],
            'out': sys.argv[2],
            'frame': sys.argv[3] if len(sys.argv) > 3 else 0,
            'maxSide': sys.argv[4] if len(sys.argv) > 4 else 0,
        })
    except Exception as error:  # noqa: BLE001 - 命令行只需要一行可读的错误
        raise SystemExit(str(error))
