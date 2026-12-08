CREATE DATABASE IF NOT EXISTS commercecore;
CREATE DATABASE IF NOT EXISTS commercecore_test;
GRANT ALL PRIVILEGES ON commercecore.* TO 'commerce_user'@'%';
GRANT ALL PRIVILEGES ON commercecore_test.* TO 'commerce_user'@'%';
FLUSH PRIVILEGES;
