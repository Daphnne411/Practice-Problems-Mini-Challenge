from pathlib import Path
from PIL import Image, ImageDraw


def icon(size):
    image = Image.new("RGB", (size, size), "#0f766e")
    draw = ImageDraw.Draw(image)
    margin = size * 0.13
    draw.rounded_rectangle((margin, margin, size - margin, size - margin), radius=size * 0.15, fill="#115e59")
    draw.rounded_rectangle((size * 0.25, size * 0.24, size * 0.49, size * 0.76), radius=size * 0.035, fill="#fffefa")
    draw.rounded_rectangle((size * 0.51, size * 0.24, size * 0.75, size * 0.76), radius=size * 0.035, fill="#f1eadb")
    draw.line((size * 0.48, size * 0.27, size * 0.48, size * 0.74), fill="#d5cbb4", width=max(2, size // 70))
    draw.line((size * 0.56, size * 0.53, size * 0.62, size * 0.59, size * 0.76, size * 0.4), fill="#e8a83e", width=max(4, size // 28), joint="curve")
    draw.ellipse((size * 0.69, size * 0.2, size * 0.75, size * 0.26), fill="#e8a83e")
    return image


output = Path(__file__).resolve().parents[1] / "icons"
output.mkdir(exist_ok=True)
for dimensions, name in ((192, "icon-192.png"), (512, "icon-512.png"), (512, "maskable-512.png"), (180, "apple-touch-icon.png")):
    icon(dimensions).save(output / name)
