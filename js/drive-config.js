/* ตั้งค่าการบันทึกโครงการลง Google Drive (ดูวิธีสร้าง Client ID ใน README หัวข้อ "บันทึกโครงการลง Google Drive")
 *
 * clientId: OAuth Client ID ประเภท "Web application" จาก Google Cloud ลงท้ายด้วย .apps.googleusercontent.com
 *           Client ID ไม่ใช่ข้อมูลลับ ใส่ในไฟล์นี้ได้ (ห้ามใส่ Client secret)
 *           ถ้าเว้นว่าง ระบบจะไม่แสดงเมนู Google Drive
 * siteUrl:  ที่อยู่เว็บที่ลงทะเบียนไว้กับ Client ID ใช้แนะนำผู้ใช้ที่เปิดเว็บจากไฟล์ในเครื่อง
 */
window.DRIVE_CONFIG = {
  clientId: '',
  siteUrl: 'https://kuncoolben-sudo.github.io/projectsummary/'
};
