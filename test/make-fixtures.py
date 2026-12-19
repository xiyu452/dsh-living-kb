"""Regenerate binary fixtures for selftest.mjs (optional; fixtures are checked in).

Run with a Python that has python-docx, openpyxl and python-pptx installed.
The PDF is a tiny hand-built text-layer PDF so pdfjs extraction is exercised.
"""
from pathlib import Path

from docx import Document
from openpyxl import Workbook
from pptx import Presentation
from pptx.util import Inches

OUT = Path(__file__).resolve().parent / "fixtures" / "sample"
OUT.mkdir(parents=True, exist_ok=True)

# ---------------------------------------------------------------- DOCX
doc = Document()
doc.add_heading("员工手册（2026 版）", 0)
doc.add_heading("第一章 入职与试用期", level=1)
doc.add_paragraph("新员工入职当天需携带身份证原件、学历证明和一张银行卡到人力资源部报到，试用期为三个月。")
doc.add_heading("年度体检安排", level=2)
doc.add_paragraph("公司每年为转正员工安排一次免费年度体检，体检机构为美年大健康，预约截止日期为每年十月三十一日。体检报告可在员工健康平台查询。")
doc.add_heading("保密义务", level=1)
doc.add_paragraph("员工对公司的商业秘密、客户资料和未公开的技术方案负有保密义务，离职后仍应继续遵守。")
doc.save(OUT / "员工手册.docx")

# ---------------------------------------------------------------- XLSX
wb = Workbook()
ws = wb.active
ws.title = "差旅预算"
ws.append(["部门", "一季度预算（元）", "负责人"])
ws.append(["市场部", 128000, "王敏"])
ws.append(["研发部", 256000, "李强"])
ws.append(["人力资源部", 64000, "赵丽"])
ws2 = wb.create_sheet("备注")
ws2.append(["说明"])
ws2.append(["市场部差旅预算包含国际航班与展会住宿，需由财务总监审批。"])
ws2.append(["研发部预算主要用于客户现场部署与培训。"])
wb.save(OUT / "预算表.xlsx")

# ---------------------------------------------------------------- PPTX
prs = Presentation()
slide = prs.slides.add_slide(prs.slide_layouts[1])
slide.shapes.title.text = "2026 新产品质量路线图"
body = slide.placeholders[1]
body.text = "第一季度完成内测\n第二季度正式发布 2.0 版本\n第三季度支持离线模式"
slide2 = prs.slides.add_slide(prs.slide_layouts[1])
slide2.shapes.title.text = "主要风险与应对"
slide2.placeholders[1].text = "供应链延期：提前锁定关键元器件\n质量回归：每两周进行一次全量测试"
prs.save(OUT / "产品介绍.pptx")

# ---------------------------------------------------------------- PDF
lines = [
    "Reimbursement Policy Handbook",
    "All travel expense claims must be submitted within seven business days.",
    "The finance team reviews claims every Wednesday and pays them by bank transfer.",
    "Receipts and itineraries are required for every reimbursement.",
]
stream_lines = ["BT", "/F1 16 Tf", "72 720 Td"]
for index, line in enumerate(lines):
    if index:
        stream_lines.append("0 -26 Td")
    escaped = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    stream_lines.append(f"({escaped}) Tj")
stream_lines.append("ET")
stream = "\n".join(stream_lines).encode("latin-1")

objects = [
    b"<< /Type /Catalog /Pages 2 0 R >>",
    b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
    b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
]
pdf = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
offsets = [0]
for number, body in enumerate(objects, start=1):
    offsets.append(len(pdf))
    pdf += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
xref = len(pdf)
pdf += f"xref\n0 {len(objects) + 1}\n".encode()
pdf += b"0000000000 65535 f \n"
for offset in offsets[1:]:
    pdf += f"{offset:010d} 00000 n \n".encode()
pdf += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
(OUT / "reimbursement-policy.pdf").write_bytes(pdf)

print("fixtures written to", OUT)
