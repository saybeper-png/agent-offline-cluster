import openpyxl
from openpyxl.styles import Font, PatternFill, Alignment

wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Праздники"

ws.append(["Дата", "Название праздника", "Тип / Категория", "Выходной день (РФ)"])

holidays = [
    ["1–8 января", "Новогодние каникулы", "Государственный", "Да"],
    ["7 января", "Рождество Христово", "Государственный / Религиозный", "Да"],
    ["25 января", "День российского студенчества", "Памятная дата", "Нет"],
    ["14 февраля", "День святого Валентина", "Международный (неофиц.)", "Нет"],
    ["23 февраля", "День защитника Отечества", "Государственный", "Да"],
    ["8 марта", "Международный женский день", "Государственный", "Да"],
    ["12 апреля", "День космонавтики", "Памятная дата", "Нет"],
    ["1 мая", "Праздник Весны и Труда", "Государственный", "Да"],
    ["9 мая", "День Победы", "Государственный", "Да"],
    ["12 июня", "День России", "Государственный", "Да"],
    ["8 июля", "День семьи, любви и верности", "Всероссийский", "Нет"],
    ["1 сентября", "День знаний", "Государственный", "Нет"],
    ["5 октября", "День учителя", "Профессиональный", "Нет"],
    ["4 ноября", "День народного единства", "Государственный", "Да"],
    ["31 декабря", "Канун Нового года", "Традиционный", "По календарю"],
]

for row in holidays:
    ws.append(row)

header_fill = PatternFill(start_color="1F4E78", end_color="1F4E78", fill_type="solid")
header_font = Font(bold=True, color="FFFFFF")

for cell in ws[1]:
    cell.fill = header_fill
    cell.font = header_font
    cell.alignment = Alignment(horizontal="center", vertical="center")

for col in ws.columns:
    max_len = max(len(str(cell.value or "")) for cell in col)
    ws.column_dimensions[col[0].column_letter].width = max_len + 4

ws.auto_filter.ref = ws.dimensions
wb.save("holidays.xlsx")
print("Готово! Файл holidays.xlsx создан.")
