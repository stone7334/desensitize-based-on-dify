"""PIL 像素化马赛克。

把目标区域先缩小到少量色块、再用最近邻放大回原尺寸，形成不可逆的
像素化效果，确保人脸信息无法被辨认。
"""

from PIL import Image

# 马赛克粒度：区域长边缩到该像素数后再放大，值越小越模糊
_MOSAIC_BLOCKS = 12


def pixelate_region(image: Image.Image, box: tuple[int, int, int, int]) -> None:
    """对 ``image`` 的 ``box`` 区域就地像素化（直接修改传入图片）。"""
    x1, y1, x2, y2 = box
    region = image.crop(box)
    w, h = region.size
    if w < 2 or h < 2:
        return
    scale = _MOSAIC_BLOCKS / max(w, h)
    small = region.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.Resampling.BILINEAR)
    pixelated = small.resize((w, h), Image.Resampling.NEAREST)
    image.paste(pixelated, (x1, y1))
